import type {
  AgentProfileCatalog,
  AgentProfileDetailResource,
  AgentProfileRegistryCommandEnvelope,
  AgentProfileRegistryCommandResult,
  AgentProfileRevisionResource,
  AgentSessionInfo,
  AutomationCommandEnvelope,
  AutomationCommandResult,
  AutomationListView,
  AutomationNotificationListView,
  AutomationNotificationReadCommand,
  AutomationNotificationReadResult,
  AutomationOccurrenceListView,
  AutomationOccurrenceRecord,
  AutomationRecord,
  AutomationRevisionView,
  AutomationSchedulePreviewRequest,
  AutomationSchedulePreviewView,
  Graph,
  McpCatalog,
  McpRegistryCommandEnvelope,
  McpRegistryCommandResult,
  McpServerDetail,
  PluginCatalog,
  PluginDetailResource,
  PluginInspection,
  PluginInspectionRequest,
  PluginRegistryCommandEnvelope,
  PluginRegistryCommandResult,
  PluginRevisionResource,
  TaskPluginCatalogView,
  TaskAgentProfileCatalogView,
  ProjectIsolation,
  ProjectRecord,
  Provider,
  PendingApprovalInfo,
  RunInfo,
  RunQuery,
  TaskCommandEnvelope,
  TaskCommandResult,
  TaskCommandStatus,
  TaskEventEnvelope,
  TaskInstructionResolution,
  TaskHookActivationDetail,
  TaskHookActivationList,
  TaskHookView,
  TaskControlView,
  TaskContextRevisionDetail,
  TaskContextView,
  TaskGoalDetail,
  TaskGoalList,
  TaskLineageView,
  TerminalSnapshot,
  UploadMetadata,
} from './types.js';
import {
  parseAgentProfileCatalog,
  parseAgentProfileDetail,
  parseAgentProfileRegistryCommandResult,
  parseAgentProfileRevisionResource,
  parseTaskAgentProfileCatalog,
} from './agentProfiles.js';
import {
  parseAutomationCommandResult,
  parseAutomationList,
  parseAutomationNotificationList,
  parseAutomationNotificationReadResult,
  parseAutomationOccurrence,
  parseAutomationOccurrenceList,
  parseAutomationRecord,
  parseAutomationRevision,
  parseAutomationSchedulePreview,
  validateAutomationCursorOrder,
} from './automations.js';
import {
  parseMcpCatalog,
  parseMcpRegistryCommandResult,
  parseMcpServerDetail,
} from './mcp.js';
import {
  parsePluginCatalog,
  parsePluginDetail,
  parsePluginInspection,
  parsePluginRegistryCommandResult,
  parsePluginRevision,
  parseTaskPluginCatalog,
} from './plugins.js';
import {
  parseExtensionCatalog,
  parseExtensionDetail,
  parseExtensionInvocations,
} from './extensions.js';
import { validateTaskControlView } from './taskControl.js';
import {
  parseTaskHookActivationDetail,
  parseTaskHookActivationList,
  parseTaskHookView,
} from './hooks.js';
import {
  validateTaskContextRevisionDetail,
  validateTaskContextView,
  validateTaskGoalDetail,
  validateTaskGoalList,
  validateTaskLineageView,
} from './taskLifecycle.js';
import type {
  ExtensionCatalog,
  ExtensionDetail,
  ExtensionInvocations,
} from './types.js';

export const SERVER_DOWN_MSG =
  'SpagheDAG server not reachable — start it with npm start';

export class ServerError extends Error {
  readonly serverDown: boolean;
  readonly status?: number;
  constructor(message: string, serverDown = false, status?: number) {
    super(message);
    this.name = 'ServerError';
    this.serverDown = serverDown;
    this.status = status;
  }
}

export function isServerDown(err: unknown): boolean {
  return err instanceof ServerError && err.serverDown;
}

function taskCommandRoute(command: TaskCommandEnvelope): { method: string; path: string } {
  const task = encodeURIComponent(command.taskId);
  switch (command.intent.type) {
    case 'task.start':
      return { method: 'POST', path: '/api/runs' };
    case 'task.rename':
    case 'task.pin':
    case 'task.archive':
    case 'task.restore':
      return { method: 'PATCH', path: `/api/runs/${task}` };
    case 'task.stop':
      return { method: 'POST', path: `/api/runs/${task}/stop` };
    case 'task.recover':
      return { method: 'POST', path: `/api/runs/${task}/recover` };
    case 'turn.continue':
      return {
        method: 'POST',
        path: `/api/runs/${task}/nodes/${encodeURIComponent(command.intent.nodeId)}/turns`,
      };
    case 'prompt.enqueue':
      return { method: 'POST', path: `/api/runs/${task}/prompts` };
    case 'prompt.cancel':
      return {
        method: 'POST',
        path: `/api/runs/${task}/prompts/${encodeURIComponent(command.intent.queueItemId)}/cancel`,
      };
    case 'queue.pause':
      return { method: 'POST', path: `/api/runs/${task}/queue/pause` };
    case 'queue.resume':
      return { method: 'POST', path: `/api/runs/${task}/queue/resume` };
    case 'turn.interrupt':
      return {
        method: 'POST',
        path: `/api/runs/${task}/turns/${encodeURIComponent(command.intent.turnId)}/interrupt`,
      };
    case 'turn.steer':
      return {
        method: 'POST',
        path: `/api/runs/${task}/turns/${encodeURIComponent(command.intent.turnId)}/steer`,
      };
    case 'goal.set':
      return { method: 'POST', path: `/api/runs/${task}/goals` };
    case 'goal.update':
      return {
        method: 'POST',
        path: `/api/runs/${task}/goals/${encodeURIComponent(command.intent.goalId)}`,
      };
    case 'task.fork':
      return { method: 'POST', path: `/api/runs/${task}/forks` };
    case 'context.compact':
      return { method: 'POST', path: `/api/runs/${task}/context/compact` };
    case 'approval.resolve':
      return {
        method: 'POST',
        path: `/api/approvals/${encodeURIComponent(command.intent.requestId)}/resolve`,
      };
    case 'approval.cancel':
      return {
        method: 'POST',
        path: `/api/approvals/${encodeURIComponent(command.intent.requestId)}/cancel`,
      };
  }
}

function isTaskCommandResult(value: unknown): value is TaskCommandResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const result = value as Partial<TaskCommandResult>;
  return result.protocol === 'spaghedag.task-command-results'
    && result.version === 1
    && typeof result.commandId === 'string'
    && typeof result.taskId === 'string'
    && typeof result.intentType === 'string'
    && ['pending', 'applied', 'rejected'].includes(String(result.status));
}

function isUploadMetadata(value: unknown): value is UploadMetadata {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const upload = value as Partial<UploadMetadata>;
  return typeof upload.uploadId === 'string'
    && typeof upload.name === 'string'
    && typeof upload.mimeType === 'string'
    && Number.isSafeInteger(upload.size)
    && (upload.size ?? -1) >= 0
    && typeof upload.sha256 === 'string'
    && /^[0-9a-f]{64}$/i.test(upload.sha256)
    && typeof upload.createdAt === 'number'
    && Number.isFinite(upload.createdAt);
}

/** Thin REST client for the SpagheDAG backend (global fetch, Node 20+). */
export class Api {
  constructor(readonly base: string, readonly signal?: AbortSignal) {}

  private async req(
    method: string,
    path: string,
    body?: unknown,
    requestSignal?: AbortSignal,
  ): Promise<unknown> {
    const signal = this.signal && requestSignal
      ? AbortSignal.any([this.signal, requestSignal])
      : requestSignal ?? this.signal;
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
    } catch {
      if (requestSignal?.aborted) {
        throw new ServerError(`request timed out: ${method} ${path}`);
      }
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 200);
      } catch {
        // ignore
      }
      throw new ServerError(
        `server error: ${res.status} ${method} ${path}${detail ? ` — ${detail}` : ''}`,
        false,
        res.status,
      );
    }
    try {
      return await res.json();
    } catch {
      return null;
    }
  }

  providers(): Promise<Provider[]> {
    return this.req('GET', '/api/providers') as Promise<Provider[]>;
  }
  templates(): Promise<Graph[]> {
    return this.req('GET', '/api/templates') as Promise<Graph[]>;
  }
  graphs(): Promise<Graph[]> {
    return this.req('GET', '/api/graphs') as Promise<Graph[]>;
  }
  async agentProfileCatalog(projectId?: string): Promise<AgentProfileCatalog> {
    const query = projectId ? `?${new URLSearchParams({ projectId }).toString()}` : '';
    return parseAgentProfileCatalog(
      await this.req('GET', `/api/agent-profiles${query}`),
      projectId ?? null,
    );
  }
  async agentProfileDetail(profileId: string, projectId?: string): Promise<AgentProfileDetailResource> {
    const query = projectId ? `?${new URLSearchParams({ projectId }).toString()}` : '';
    return parseAgentProfileDetail(await this.req(
      'GET',
      `/api/agent-profiles/${encodeURIComponent(profileId)}${query}`,
    ), profileId);
  }
  async agentProfileRevision(
    profileId: string,
    revisionId: string,
    projectId?: string,
  ): Promise<AgentProfileRevisionResource> {
    const query = projectId ? `?${new URLSearchParams({ projectId }).toString()}` : '';
    const resource = parseAgentProfileRevisionResource(await this.req(
      'GET',
      `/api/agent-profiles/${encodeURIComponent(profileId)}/revisions/${encodeURIComponent(revisionId)}${query}`,
    ));
    if (resource.revision.profileId !== profileId || resource.revision.revisionId !== revisionId) {
      throw new Error('server returned a different Agent Profile revision');
    }
    return resource;
  }
  async taskAgentProfiles(id: string): Promise<TaskAgentProfileCatalogView> {
    return parseTaskAgentProfileCatalog(await this.req(
      'GET', `/api/runs/${encodeURIComponent(id)}/agent-profiles`,
    ), id);
  }
  async mcpCatalog(projectId?: string): Promise<McpCatalog> {
    const query = projectId ? `?${new URLSearchParams({ projectId }).toString()}` : '';
    return parseMcpCatalog(await this.req('GET', `/api/mcp${query}`));
  }
  async mcpServer(serverId: string, projectId?: string): Promise<McpServerDetail> {
    const query = projectId ? `?${new URLSearchParams({ projectId }).toString()}` : '';
    return parseMcpServerDetail(await this.req(
      'GET',
      `/api/mcp/${encodeURIComponent(serverId)}${query}`,
    ));
  }
  async pluginCatalog(projectId?: string): Promise<PluginCatalog> {
    const query = projectId ? `?${new URLSearchParams({ projectId }).toString()}` : '';
    return parsePluginCatalog(await this.req('GET', `/api/plugins${query}`));
  }
  async inspectPlugin(request: PluginInspectionRequest): Promise<PluginInspection> {
    return parsePluginInspection(await this.req('POST', '/api/plugins/inspections', request));
  }
  async pluginInspection(inspectionId: string): Promise<PluginInspection> {
    return parsePluginInspection(await this.req(
      'GET',
      `/api/plugins/inspections/${encodeURIComponent(inspectionId)}`,
    ));
  }
  async pluginDetail(pluginId: string, projectId?: string): Promise<PluginDetailResource> {
    const query = projectId ? `?${new URLSearchParams({ projectId }).toString()}` : '';
    return parsePluginDetail(await this.req(
      'GET',
      `/api/plugins/${encodeURIComponent(pluginId)}${query}`,
    ));
  }
  async pluginRevision(
    pluginId: string,
    revisionId: string,
    projectId?: string,
  ): Promise<PluginRevisionResource> {
    const query = projectId ? `?${new URLSearchParams({ projectId }).toString()}` : '';
    return parsePluginRevision(await this.req(
      'GET',
      `/api/plugins/${encodeURIComponent(pluginId)}/revisions/${encodeURIComponent(revisionId)}${query}`,
    ));
  }
  async taskPlugins(id: string): Promise<TaskPluginCatalogView> {
    const catalog = parseTaskPluginCatalog(await this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/plugins`,
    ));
    if (catalog.taskId !== id) throw new Error('server returned a plugin snapshot for a different task');
    return catalog;
  }
  async taskHooks(id: string): Promise<TaskHookView> {
    return parseTaskHookView(await this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/hooks`,
    ), id);
  }
  async taskHookActivations(id: string, options: {
    beforeSeq?: number;
    afterSeq?: number;
    limit?: number;
  } = {}): Promise<TaskHookActivationList> {
    if (options.beforeSeq !== undefined && options.afterSeq !== undefined) {
      throw new Error('hook activation pagination cannot use beforeSeq and afterSeq together');
    }
    for (const [name, value] of [['beforeSeq', options.beforeSeq], ['afterSeq', options.afterSeq]] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
        throw new Error(`hook activation ${name} must be a positive safe integer`);
      }
    }
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100)) {
      throw new Error('hook activation limit must be a safe integer from 1 through 100');
    }
    const query = new URLSearchParams();
    if (options.beforeSeq !== undefined) query.set('beforeSeq', String(options.beforeSeq));
    if (options.afterSeq !== undefined) query.set('afterSeq', String(options.afterSeq));
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const view = parseTaskHookActivationList(await this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/hooks/activations${suffix}`,
    ), id);
    const expectedOrder = options.afterSeq === undefined ? 'desc' : 'asc';
    if (view.order !== expectedOrder) throw new Error(`server returned hook activation page in ${view.order}; expected ${expectedOrder}`);
    return view;
  }
  async taskHookActivation(id: string, activationId: string): Promise<TaskHookActivationDetail> {
    return parseTaskHookActivationDetail(await this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/hooks/activations/${encodeURIComponent(activationId)}`,
    ), id, activationId);
  }
  async taskMcp(id: string): Promise<McpCatalog> {
    const catalog = parseMcpCatalog(await this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/mcp`,
    ));
    if (catalog.taskId !== id) throw new Error('server returned an MCP snapshot for a different task');
    return catalog;
  }
  async automations(options: {
    status?: AutomationRecord['status'];
    projectId?: string;
    afterCursor?: number;
    beforeCursor?: number;
    limit?: number;
  } = {}): Promise<AutomationListView> {
    if (options.afterCursor !== undefined && options.beforeCursor !== undefined) {
      throw new Error('automation pagination cannot use afterCursor and beforeCursor together');
    }
    const query = new URLSearchParams();
    if (options.status) query.set('status', options.status);
    if (options.projectId) query.set('projectId', options.projectId);
    if (options.afterCursor !== undefined) query.set('afterCursor', String(options.afterCursor));
    if (options.beforeCursor !== undefined) query.set('beforeCursor', String(options.beforeCursor));
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const suffix = query.size ? `?${query.toString()}` : '';
    const view = parseAutomationList(await this.req('GET', `/api/automations${suffix}`));
    validateAutomationCursorOrder(
      view.items.map((item) => item.cursor),
      options.afterCursor !== undefined ? 'ascending' : 'descending',
      'automation list',
    );
    return view;
  }
  async automation(id: string): Promise<AutomationRecord> {
    return parseAutomationRecord(await this.req(
      'GET', `/api/automations/${encodeURIComponent(id)}`,
    ), id);
  }
  async automationRevision(id: string, definitionRevision: number): Promise<AutomationRevisionView> {
    return parseAutomationRevision(await this.req(
      'GET',
      `/api/automations/${encodeURIComponent(id)}/revisions/${encodeURIComponent(String(definitionRevision))}`,
    ), id, definitionRevision);
  }
  async automationOccurrences(id: string, options: {
    afterCursor?: number;
    beforeCursor?: number;
    limit?: number;
  } = {}): Promise<AutomationOccurrenceListView> {
    if (options.afterCursor !== undefined && options.beforeCursor !== undefined) {
      throw new Error('occurrence pagination cannot use afterCursor and beforeCursor together');
    }
    const query = new URLSearchParams();
    if (options.afterCursor !== undefined) query.set('afterCursor', String(options.afterCursor));
    if (options.beforeCursor !== undefined) query.set('beforeCursor', String(options.beforeCursor));
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const suffix = query.size ? `?${query.toString()}` : '';
    const view = parseAutomationOccurrenceList(await this.req(
      'GET', `/api/automations/${encodeURIComponent(id)}/occurrences${suffix}`,
    ), id);
    validateAutomationCursorOrder(
      view.items.map((item) => item.cursor),
      options.afterCursor !== undefined ? 'ascending' : 'descending',
      'automation occurrence list',
    );
    return view;
  }
  async automationOccurrence(occurrenceId: string): Promise<AutomationOccurrenceRecord> {
    return parseAutomationOccurrence(await this.req(
      'GET', `/api/automation-occurrences/${encodeURIComponent(occurrenceId)}`,
    ), occurrenceId);
  }
  async previewAutomationSchedule(
    request: AutomationSchedulePreviewRequest,
  ): Promise<AutomationSchedulePreviewView> {
    return parseAutomationSchedulePreview(await this.req(
      'POST', '/api/automations/schedule-preview', request,
    ));
  }
  async automationNotifications(options: {
    actor: string;
    afterCursor?: number;
    beforeCursor?: number;
    unreadOnly?: boolean;
    limit?: number;
  }): Promise<AutomationNotificationListView> {
    if (options.afterCursor !== undefined && options.beforeCursor !== undefined) {
      throw new Error('notification pagination cannot use afterCursor and beforeCursor together');
    }
    const query = new URLSearchParams({ actor: options.actor });
    if (options.afterCursor !== undefined) query.set('afterCursor', String(options.afterCursor));
    if (options.beforeCursor !== undefined) query.set('beforeCursor', String(options.beforeCursor));
    if (options.unreadOnly !== undefined) query.set('unreadOnly', String(options.unreadOnly));
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const view = parseAutomationNotificationList(await this.req(
      'GET', `/api/automation-notifications?${query.toString()}`,
    ), options.actor);
    validateAutomationCursorOrder(
      view.items.map((item) => item.cursor),
      options.afterCursor !== undefined ? 'ascending' : 'descending',
      'automation notification list',
    );
    return view;
  }
  projects(includeArchived = false): Promise<ProjectRecord[]> {
    return this.req('GET', `/api/projects${includeArchived ? '?archived=true' : ''}`) as Promise<
      ProjectRecord[]
    >;
  }
  addProject(payload: {
    root: string;
    name?: string;
    trusted: true;
    defaultGraphId?: string;
    isolation?: ProjectIsolation;
  }): Promise<ProjectRecord> {
    return this.req('POST', '/api/projects', payload) as Promise<ProjectRecord>;
  }
  updateProject(
    id: string,
    patch: Partial<Pick<ProjectRecord, 'name' | 'defaultGraphId' | 'isolation' | 'color' | 'pinned' | 'archived'>>,
  ): Promise<ProjectRecord> {
    return this.req('PATCH', `/api/projects/${encodeURIComponent(id)}`, patch) as Promise<ProjectRecord>;
  }

  async putUpload(
    uploadId: string,
    name: string,
    mimeType: string,
    bytes: Uint8Array,
  ): Promise<UploadMetadata> {
    const path = `/api/uploads/${encodeURIComponent(uploadId)}`;
    let response: Response;
    try {
      response = await fetch(this.base + path, {
        method: 'PUT',
        headers: {
          'content-type': mimeType,
          'x-spaghedag-filename': encodeURIComponent(name),
        },
        body: bytes,
        signal: this.signal,
      });
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    let raw = '';
    let payload: unknown;
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    if (!response.ok || !isUploadMetadata(payload)) {
      throw new ServerError(
        `server error: ${response.status} PUT ${path}${raw ? ` — ${raw.slice(0, 300)}` : ''}`,
      );
    }
    return payload;
  }

  async uploadMetadata(uploadId: string): Promise<UploadMetadata | undefined> {
    const path = `/api/uploads/${encodeURIComponent(uploadId)}`;
    let response: Response;
    try {
      response = await fetch(this.base + path, { signal: this.signal });
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    if (response.status === 404) return undefined;
    let raw = '';
    let payload: unknown;
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    if (!response.ok || !isUploadMetadata(payload)) {
      throw new ServerError(
        `server error: ${response.status} GET ${path}${raw ? ` — ${raw.slice(0, 300)}` : ''}`,
      );
    }
    return payload;
  }
  createTerminal(cwd: string, cols = 100, rows = 30, signal?: AbortSignal): Promise<TerminalSnapshot> {
    return this.req('POST', '/api/terminal/sessions', { cwd, cols, rows }, signal) as Promise<TerminalSnapshot>;
  }
  terminalOutput(id: string, cursor = 0, signal?: AbortSignal): Promise<TerminalSnapshot> {
    const query = new URLSearchParams({ cursor: String(cursor) });
    return this.req(
      'GET',
      `/api/terminal/sessions/${encodeURIComponent(id)}/output?${query.toString()}`,
      undefined,
      signal,
    ) as Promise<TerminalSnapshot>;
  }
  async terminalInput(id: string, data: string, signal?: AbortSignal): Promise<void> {
    await this.req('POST', `/api/terminal/sessions/${encodeURIComponent(id)}/input`, { data }, signal);
  }
  async resizeTerminal(id: string, cols: number, rows: number, signal?: AbortSignal): Promise<void> {
    await this.req('POST', `/api/terminal/sessions/${encodeURIComponent(id)}/resize`, { cols, rows }, signal);
  }
  async closeTerminal(id: string, signal?: AbortSignal): Promise<void> {
    await this.req('DELETE', `/api/terminal/sessions/${encodeURIComponent(id)}`, undefined, signal);
  }
  startRun(payload: {
    graphId?: string;
    graph?: Graph;
    prompt: string;
    cwd?: string;
    projectId?: string;
  }): Promise<{ runId: string }> {
    return this.req('POST', '/api/runs', payload) as Promise<{ runId: string }>;
  }
  runs(query: RunQuery = {}): Promise<RunInfo[]> {
    const params = new URLSearchParams();
    if (query.q?.trim()) params.set('q', query.q.trim());
    if (query.projectId?.trim()) params.set('projectId', query.projectId.trim());
    if (query.archived === 'all') params.set('archived', 'all');
    else if (query.archived === true) params.set('archived', 'true');
    else if (query.archived === false) params.set('archived', 'false');
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    return this.req('GET', `/api/runs${suffix}`) as Promise<RunInfo[]>;
  }
  run(id: string): Promise<RunInfo & { transcript?: unknown; events?: unknown }> {
    return this.req('GET', `/api/runs/${encodeURIComponent(id)}`) as Promise<
      RunInfo & { transcript?: unknown; events?: unknown }
    >;
  }
  async taskControl(id: string): Promise<TaskControlView> {
    const control = validateTaskControlView(
      await this.req('GET', `/api/runs/${encodeURIComponent(id)}/control`),
    );
    if (control.taskId !== id) {
      throw new Error('server returned task control state for a different task');
    }
    return control;
  }
  async taskGoals(id: string): Promise<TaskGoalList> {
    return validateTaskGoalList(
      await this.req('GET', `/api/runs/${encodeURIComponent(id)}/goals`),
      id,
    );
  }
  async taskGoal(id: string, goalId: string): Promise<TaskGoalDetail> {
    return validateTaskGoalDetail(await this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/goals/${encodeURIComponent(goalId)}`,
    ), id, goalId);
  }
  async taskLineage(id: string): Promise<TaskLineageView> {
    return validateTaskLineageView(
      await this.req('GET', `/api/runs/${encodeURIComponent(id)}/lineage`),
      id,
    );
  }
  async taskContext(id: string): Promise<TaskContextView> {
    return validateTaskContextView(
      await this.req('GET', `/api/runs/${encodeURIComponent(id)}/context`),
      id,
    );
  }
  async taskContextRevision(id: string, revisionId: string): Promise<TaskContextRevisionDetail> {
    return validateTaskContextRevisionDetail(await this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/context/revisions/${encodeURIComponent(revisionId)}`,
    ), id, revisionId);
  }
  taskEvent(id: string, seq: number): Promise<TaskEventEnvelope> {
    return this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/events/${encodeURIComponent(String(seq))}`,
    ) as Promise<TaskEventEnvelope>;
  }
  taskInstructions(id: string): Promise<TaskInstructionResolution> {
    return this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/instructions`,
    ) as Promise<TaskInstructionResolution>;
  }
  async extensions(workspace: { projectId: string } | { cwd: string }): Promise<ExtensionCatalog> {
    const params = new URLSearchParams();
    if ('projectId' in workspace) params.set('projectId', workspace.projectId);
    else params.set('cwd', workspace.cwd);
    return parseExtensionCatalog(await this.req('GET', `/api/extensions?${params.toString()}`));
  }
  async taskExtensions(id: string): Promise<ExtensionCatalog> {
    return parseExtensionCatalog(await this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/extensions`,
    ));
  }
  async extensionDetail(
    extensionId: string,
    workspace: { projectId: string } | { cwd: string },
  ): Promise<ExtensionDetail> {
    const params = new URLSearchParams();
    if ('projectId' in workspace) params.set('projectId', workspace.projectId);
    else params.set('cwd', workspace.cwd);
    return parseExtensionDetail(await this.req(
      'GET',
      `/api/extensions/${encodeURIComponent(extensionId)}?${params.toString()}`,
    ));
  }
  async taskExtensionDetail(id: string, extensionId: string): Promise<ExtensionDetail> {
    return parseExtensionDetail(await this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/extensions/${encodeURIComponent(extensionId)}`,
    ));
  }
  async taskExtensionInvocations(id: string): Promise<ExtensionInvocations> {
    return parseExtensionInvocations(await this.req(
      'GET',
      `/api/runs/${encodeURIComponent(id)}/extension-invocations`,
    ));
  }
  stopRun(id: string): Promise<unknown> {
    return this.req('POST', `/api/runs/${encodeURIComponent(id)}/stop`);
  }
  updateRun(
    id: string,
    patch: Partial<Pick<RunInfo, 'title' | 'pinned' | 'archived'>>,
  ): Promise<RunInfo> {
    return this.req('PATCH', `/api/runs/${encodeURIComponent(id)}`, patch) as Promise<RunInfo>;
  }
  exportRun(id: string): Promise<unknown> {
    return this.req('GET', `/api/runs/${encodeURIComponent(id)}/export`);
  }
  acpSessions(runId?: string): Promise<AgentSessionInfo[]> {
    const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    return this.req('GET', `/api/acp/sessions${query}`) as Promise<AgentSessionInfo[]>;
  }
  pendingApprovals(runId?: string): Promise<PendingApprovalInfo[]> {
    const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    return this.req('GET', `/api/approvals${query}`) as Promise<PendingApprovalInfo[]>;
  }
  continueAcpTurn(runId: string, nodeId: string, prompt: string): Promise<unknown> {
    return this.req(
      'POST',
      `/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/turns`,
      { prompt },
    );
  }
  resolveApproval(id: string, optionId: string): Promise<unknown> {
    return this.req('POST', `/api/approvals/${encodeURIComponent(id)}/resolve`, { optionId });
  }
  cancelApproval(id: string): Promise<unknown> {
    return this.req('POST', `/api/approvals/${encodeURIComponent(id)}/cancel`);
  }

  /**
   * Send a v1 mutating command. Protocol results are returned even when the
   * HTTP status is non-2xx so the caller can durably record a rejection.
   */
  async dispatchTaskCommand(command: TaskCommandEnvelope): Promise<TaskCommandResult> {
    const route = taskCommandRoute(command);
    let response: Response;
    try {
      // Headless callers bind this to their hard invocation wall. If it aborts
      // after bytes leave the process, TaskCommandClient retains the exact
      // durable envelope as uncertain; it is never silently retried.
      response = await fetch(this.base + route.path, {
        method: route.method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command),
        signal: this.signal,
      });
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }

    let payload: unknown;
    let raw = '';
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    if (isTaskCommandResult(payload)) return payload;

    const detail =
      typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? String((payload as { error?: unknown }).error ?? raw).slice(0, 300)
        : raw.slice(0, 300);
    throw new ServerError(
      `server error: ${response.status} ${route.method} ${route.path}${detail ? ` — ${detail}` : ''}`,
    );
  }

  /**
   * Dispatch one separately versioned MCP registry mutation. Recorded
   * rejections remain authoritative receipts even when HTTP is non-2xx.
   */
  async dispatchMcpRegistryCommand(
    command: McpRegistryCommandEnvelope,
  ): Promise<McpRegistryCommandResult> {
    const path = '/api/mcp/commands';
    let response: Response;
    try {
      response = await fetch(this.base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command),
        signal: this.signal,
      });
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    let payload: unknown;
    let raw = '';
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    try {
      return parseMcpRegistryCommandResult(payload);
    } catch {
      const detail = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? String((payload as { error?: unknown }).error ?? raw).slice(0, 300)
        : raw.slice(0, 300);
      throw new ServerError(
        `server error: ${response.status} POST ${path}${detail ? ` — ${detail}` : ''}`,
        false,
        response.status,
      );
    }
  }

  /** Dispatch one separately versioned plugin registry mutation. */
  async dispatchPluginRegistryCommand(
    command: PluginRegistryCommandEnvelope,
  ): Promise<PluginRegistryCommandResult> {
    const path = '/api/plugins/commands';
    let response: Response;
    try {
      response = await fetch(this.base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command),
        signal: this.signal,
      });
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    let payload: unknown;
    let raw = '';
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    try {
      return parsePluginRegistryCommandResult(payload);
    } catch {
      const detail = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? String((payload as { error?: unknown }).error ?? raw).slice(0, 300)
        : raw.slice(0, 300);
      throw new ServerError(
        `server error: ${response.status} POST ${path}${detail ? ` — ${detail}` : ''}`,
        false,
        response.status,
      );
    }
  }

  /** Dispatch one durable Agent Profile registry mutation. */
  async dispatchAgentProfileRegistryCommand(
    command: AgentProfileRegistryCommandEnvelope,
  ): Promise<AgentProfileRegistryCommandResult> {
    const path = '/api/agent-profiles/commands';
    let response: Response;
    try {
      response = await fetch(this.base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command),
        signal: this.signal,
      });
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    let raw = '';
    let payload: unknown;
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    try {
      return parseAgentProfileRegistryCommandResult(payload);
    } catch {
      const detail = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? String((payload as { error?: unknown }).error ?? raw).slice(0, 300)
        : raw.slice(0, 300);
      throw new ServerError(
        `server error: ${response.status} POST ${path}${detail ? ` — ${detail}` : ''}`,
        false,
        response.status,
      );
    }
  }

  async agentProfileCommandStatus(
    commandId: string,
  ): Promise<AgentProfileRegistryCommandResult | undefined> {
    const path = `/api/agent-profiles/commands/${encodeURIComponent(commandId)}`;
    let response: Response;
    try {
      response = await fetch(this.base + path, { signal: this.signal });
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    if (response.status === 404) return undefined;
    let raw = '';
    let payload: unknown;
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    try {
      return parseAgentProfileRegistryCommandResult(payload);
    } catch {
      throw new ServerError(
        `server error: ${response.status} GET ${path}${raw ? ` — ${raw.slice(0, 300)}` : ''}`,
        false,
        response.status,
      );
    }
  }

  /** Dispatch one durable Automation V1 mutation, preserving recorded rejections. */
  async dispatchAutomationCommand(
    command: AutomationCommandEnvelope,
  ): Promise<AutomationCommandResult> {
    const path = '/api/automations/commands';
    let response: Response;
    try {
      response = await fetch(this.base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command),
        signal: this.signal,
      });
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    let raw = '';
    let payload: unknown;
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    try {
      return parseAutomationCommandResult(payload);
    } catch {
      const detail = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? String((payload as { error?: unknown }).error ?? raw).slice(0, 300)
        : raw.slice(0, 300);
      throw new ServerError(
        `server error: ${response.status} POST ${path}${detail ? ` — ${detail}` : ''}`,
        false,
        response.status,
      );
    }
  }

  async automationCommandStatus(commandId: string): Promise<AutomationCommandResult | undefined> {
    const path = `/api/automations/commands/${encodeURIComponent(commandId)}`;
    let response: Response;
    try {
      response = await fetch(this.base + path, { signal: this.signal });
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    if (response.status === 404) return undefined;
    let raw = '';
    let payload: unknown;
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    try {
      return parseAutomationCommandResult(payload);
    } catch {
      throw new ServerError(
        `server error: ${response.status} GET ${path}${raw ? ` — ${raw.slice(0, 300)}` : ''}`,
        false,
        response.status,
      );
    }
  }

  async dispatchAutomationNotificationRead(
    command: AutomationNotificationReadCommand,
  ): Promise<AutomationNotificationReadResult> {
    const path = '/api/automation-notifications/read';
    let response: Response;
    try {
      response = await fetch(this.base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command),
        signal: this.signal,
      });
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    let raw = '';
    let payload: unknown;
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    try {
      return parseAutomationNotificationReadResult(payload);
    } catch {
      throw new ServerError(
        `server error: ${response.status} POST ${path}${raw ? ` — ${raw.slice(0, 300)}` : ''}`,
        false,
        response.status,
      );
    }
  }

  async taskCommandStatus(commandId: string): Promise<TaskCommandStatus | undefined> {
    let response: Response;
    const path = `/api/commands/${encodeURIComponent(commandId)}`;
    try {
      response = await fetch(this.base + path);
    } catch {
      throw new ServerError(SERVER_DOWN_MSG, true);
    }
    if (response.status === 404) return undefined;
    let payload: unknown;
    let raw = '';
    try {
      raw = await response.text();
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    if (!response.ok || !isTaskCommandResult(payload)) {
      throw new ServerError(
        `server error: ${response.status} GET ${path}${raw ? ` — ${raw.slice(0, 300)}` : ''}`,
      );
    }
    return payload as TaskCommandStatus;
  }
}
