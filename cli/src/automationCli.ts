import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Api } from './api.js';
import {
  formatAutomationListHuman,
  formatAutomationNotificationsHuman,
  formatAutomationOccurrenceHuman,
  formatAutomationOccurrencesHuman,
  formatAutomationRecordHuman,
  formatAutomationRevisionHuman,
  formatAutomationSchedulePreviewHuman,
  parseAutomationScheduleInput,
  validateAutomationDefinitionInput,
} from './automations.js';
import {
  AutomationCommandClient,
  AutomationNotificationCommandClient,
} from './automationCommands.js';
import { waitForAutomationOccurrence } from './automationEvents.js';
import { CLI_EXIT_CODE } from './exitCodes.js';
import { parseEventReference, resolveTaskReferences, type ReferenceDraft } from './references.js';
import { resolveProjectSpec } from './projects.js';
import type {
  AutomationDefinitionInput,
  AutomationMisfirePolicy,
  AutomationNotificationPolicy,
  AutomationOccurrenceRecord,
  AutomationReferenceInput,
  AutomationScheduleInput,
  AutomationStatus,
  ProjectRecord,
} from './types.js';

export const AUTOMATION_OPTION_NAMES = [
  'automation-id', 'definition-file', 'at', 'cron', 'timezone', 'target-task',
  'misfire', 'grace-ms', 'max-catch-up', 'overlap', 'max-active', 'max-pending',
  'notify', 'status', 'after', 'after-cursor', 'before-cursor', 'limit', 'count', 'unread',
] as const;

export interface AutomationCliIo {
  stdout: Pick<NodeJS.WriteStream, 'write'>;
  stderr: Pick<NodeJS.WriteStream, 'write'>;
}

interface AutomationCliContext {
  api: Api;
  server: string;
  args: string[];
  values: Record<string, unknown>;
  io?: AutomationCliIo;
}

function option(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function multiple(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function supplied(value: unknown): boolean {
  return value !== undefined && value !== false && (!Array.isArray(value) || value.length > 0);
}

function assertAllowed(values: Record<string, unknown>, allowed: readonly string[], usage: string): void {
  const permitted = new Set([...allowed, 'help', 'version']);
  const unexpected = Object.entries(values).find(([key, value]) => !permitted.has(key) && supplied(value));
  if (unexpected) throw new Error(`${usage}; --${unexpected[0]} is not valid for this command`);
}

const DEFINITION_OPTIONS = [
  'definition-file', 'automation-id', 'command-id', 'prompt', 'at', 'cron', 'timezone',
  'target-task', 'project', 'node', 'graph', 'workspace', 'misfire', 'grace-ms',
  'max-catch-up', 'overlap', 'max-active', 'max-pending', 'notify', 'file', 'folder',
  'upload', 'image', 'git-diff', 'git-diff-mode', 'task-ref', 'event-ref', 'json',
] as const;

function safeInteger(value: unknown, label: string, minimum = 0): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw new Error(`${label} must be a safe integer >= ${minimum}`);
  return parsed;
}

function positive(value: unknown, label: string): number | undefined {
  return safeInteger(value, label, 1);
}

function derivedUuid(commandId: string, purpose: string): string {
  const hex = createHash('sha256').update(`spaghedag.cli.automation.v1:${purpose}:${commandId}`).digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`;
}

function referenceDrafts(values: Record<string, unknown>): ReferenceDraft[] {
  const drafts: ReferenceDraft[] = [];
  for (const path of multiple(values.file)) drafts.push({ kind: 'file', path });
  for (const path of multiple(values.folder)) drafts.push({ kind: 'folder', path });
  for (const path of multiple(values.upload)) drafts.push({ kind: 'upload', path, imageOnly: false });
  for (const path of multiple(values.image)) drafts.push({ kind: 'upload', path, imageOnly: true });
  const diffMode = option(values['git-diff-mode']) ?? 'both';
  if (!['working', 'staged', 'both'].includes(diffMode)) throw new Error('--git-diff-mode must be working, staged, or both');
  for (const path of multiple(values['git-diff'])) {
    drafts.push({ kind: 'git_diff', mode: diffMode as 'working' | 'staged' | 'both', path });
  }
  for (const taskId of multiple(values['task-ref'])) drafts.push({ kind: 'task', taskId });
  for (const spec of multiple(values['event-ref'])) drafts.push({ kind: 'event', ...parseEventReference(spec) });
  return drafts;
}

function automationReferences(references: Awaited<ReturnType<typeof resolveTaskReferences>>['references']): AutomationReferenceInput[] {
  return references.map((reference) => ({
    ...reference,
    capture: reference.type === 'project_file' || reference.type === 'project_folder' || reference.type === 'git_diff'
      ? 'at_occurrence'
      : 'at_definition',
  } as AutomationReferenceInput));
}

function scheduleFromValues(values: Record<string, unknown>): AutomationScheduleInput {
  const at = option(values.at);
  const cron = option(values.cron);
  if ((at ? 1 : 0) + (cron ? 1 : 0) !== 1) throw new Error('exactly one of --at or --cron is required');
  if (at) {
    if (values.timezone !== undefined) throw new Error('--timezone applies only to --cron');
    const numeric = /^\d+$/.test(at) ? Number(at) : at;
    return parseAutomationScheduleInput({ kind: 'at', at: numeric });
  }
  const timezone = option(values.timezone);
  if (!timezone) throw new Error('--cron requires --timezone <IANA-zone>');
  return parseAutomationScheduleInput({
    kind: 'cron', expression: cron!, timezone,
    dialect: 'numeric-vixie-5', dstPolicy: { gap: 'skip', overlap: 'first' },
  });
}

function misfireFromValues(values: Record<string, unknown>): AutomationMisfirePolicy | undefined {
  const mode = option(values.misfire);
  const graceMs = positive(values['grace-ms'], '--grace-ms');
  const maxOccurrences = positive(values['max-catch-up'], '--max-catch-up');
  if (!mode && graceMs === undefined && maxOccurrences === undefined) return undefined;
  if (!mode || !['skip', 'fire_once', 'catch_up'].includes(mode)) {
    throw new Error('--misfire must be skip, fire_once, or catch_up');
  }
  if (mode === 'skip') {
    if (graceMs !== undefined || maxOccurrences !== undefined) throw new Error('skip misfire policy accepts no grace/catch-up options');
    return { mode };
  }
  if (graceMs === undefined) throw new Error(`${mode} misfire policy requires --grace-ms`);
  if (mode === 'fire_once') {
    if (maxOccurrences !== undefined) throw new Error('--max-catch-up requires --misfire catch_up');
    return { mode, graceMs };
  }
  if (maxOccurrences === undefined) throw new Error('catch_up misfire policy requires --max-catch-up');
  return { mode: 'catch_up', graceMs, maxOccurrences };
}

function notificationsFromValues(values: Record<string, unknown>): AutomationNotificationPolicy | undefined {
  if (!supplied(values.notify)) return undefined;
  const notifyOn = multiple(values.notify) as AutomationNotificationPolicy['notifyOn'];
  const allowed = new Set(['success', 'failure', 'needs_attention', 'skipped']);
  if (notifyOn.some((item) => !allowed.has(item)) || new Set(notifyOn).size !== notifyOn.length) {
    throw new Error('--notify must be unique success, failure, needs_attention, or skipped values');
  }
  return { notifyOn };
}

function readDefinitionFile(path: string): AutomationDefinitionInput {
  const resolved = resolve(path);
  const bytes = readFileSync(resolved);
  if (bytes.byteLength > 2 * 1024 * 1024) throw new Error('--definition-file exceeds 2 MiB');
  let decoded: unknown;
  try {
    decoded = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error(`invalid JSON in --definition-file ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateAutomationDefinitionInput(decoded);
}

export function automationDefinitionFromFile(path: string): AutomationDefinitionInput {
  return readDefinitionFile(path);
}

async function projectContext(api: Api, spec: string): Promise<ProjectRecord> {
  return resolveProjectSpec(await api.projects(), spec);
}

async function buildDefinition(
  api: Api,
  values: Record<string, unknown>,
  name: string | undefined,
  commandId: string,
): Promise<AutomationDefinitionInput> {
  const definitionFile = option(values['definition-file']);
  if (definitionFile) {
    const conflicting = [
      'at', 'cron', 'timezone', 'target-task', 'misfire', 'grace-ms', 'max-catch-up',
      'overlap', 'max-active', 'max-pending', 'notify', 'file', 'folder', 'upload', 'image',
      'git-diff', 'task-ref', 'event-ref', 'prompt', 'project', 'node', 'workspace',
    ].find((key) => supplied(values[key]));
    if (name || conflicting) throw new Error(`--definition-file cannot be combined with ${name ? 'a positional name' : `--${conflicting}`}`);
    return readDefinitionFile(definitionFile);
  }
  if (!name?.trim()) throw new Error('automation create/update requires a name or --definition-file');
  const prompt = option(values.prompt);
  if (!prompt?.trim()) throw new Error('automation definition requires -p/--prompt');
  const schedule = scheduleFromValues(values);
  const targetTask = option(values['target-task']);
  const projectSpec = option(values.project);
  if ((targetTask ? 1 : 0) + (projectSpec ? 1 : 0) !== 1) {
    throw new Error('choose exactly one target: --project <project> for a fresh task or --target-task <task-id>');
  }
  const drafts = referenceDrafts(values);
  let target: AutomationDefinitionInput['target'];
  if (targetTask) {
    const nodeId = option(values.node);
    if (!nodeId) throw new Error('--target-task requires --node <node-id>');
    if (values.workspace !== undefined) throw new Error('--workspace applies only to fresh-task automations');
    const task = await api.run(targetTask);
    const projects = await api.projects();
    const project = typeof task.projectId === 'string'
      ? projects.find((item) => item.id === task.projectId)
      : undefined;
    const resolved = await resolveTaskReferences(api, drafts, {
      commandId,
      ...(project ? { project } : {}),
      workspace: typeof task.cwd === 'string'
        ? { root: task.cwd, ...(typeof task.projectId === 'string' ? { projectId: task.projectId } : {}), label: `task ${targetTask}` }
        : undefined,
      localBase: typeof task.cwd === 'string' ? task.cwd : undefined,
    });
    target = {
      kind: 'existing_task', taskId: targetTask, nodeId, prompt,
      ...(resolved.references.length ? { references: automationReferences(resolved.references) } : {}),
    };
  } else {
    if (values.node !== undefined) throw new Error('--node applies only with --target-task');
    const project = await projectContext(api, projectSpec!);
    const workspaceMode = option(values.workspace);
    if (workspaceMode !== undefined && !['isolated_git_worktree', 'shared_read_only'].includes(workspaceMode)) {
      throw new Error('--workspace must be isolated_git_worktree or shared_read_only for automations');
    }
    const resolved = await resolveTaskReferences(api, drafts, {
      commandId, project, localBase: project.root,
    });
    target = {
      kind: 'fresh_task', projectId: project.id, prompt,
      ...(option(values.graph) ? { graphId: option(values.graph)! } : {}),
      ...(resolved.references.length ? { references: automationReferences(resolved.references) } : {}),
      // Omission intentionally preserves the server-owned V1 default:
      // shared_read_only. Isolation is an explicit opt-in with no fallback.
      ...(workspaceMode ? {
        workspace: { mode: workspaceMode as 'isolated_git_worktree' | 'shared_read_only' },
      } : {}),
    };
  }
  const overlap = option(values.overlap);
  const maxActive = positive(values['max-active'], '--max-active');
  const maxPending = positive(values['max-pending'], '--max-pending');
  if ((overlap || maxActive !== undefined || maxPending !== undefined)
    && (!overlap || maxActive === undefined || maxPending === undefined)) {
    throw new Error('--overlap, --max-active, and --max-pending must be supplied together');
  }
  if (overlap && !['skip', 'queue', 'coalesce_latest'].includes(overlap)) {
    throw new Error('--overlap must be skip, queue, or coalesce_latest');
  }
  const misfirePolicy = misfireFromValues(values);
  const notifications = notificationsFromValues(values);
  return validateAutomationDefinitionInput({
    name: name.trim(), schedule, target,
    ...(misfirePolicy ? { misfirePolicy } : {}),
    ...(overlap ? { concurrencyPolicy: { maxActive: maxActive!, overlap, maxPending: maxPending! } } : {}),
    unattendedPolicy: { approvalPolicy: 'deny', uncertainEffect: 'needs_attention' },
    ...(notifications ? { notifications } : {}),
  });
}

function pagination(values: Record<string, unknown>): {
  afterCursor?: number;
  beforeCursor?: number;
  limit?: number;
} {
  const afterCursor = safeInteger(values['after-cursor'], '--after-cursor');
  const beforeCursor = safeInteger(values['before-cursor'], '--before-cursor');
  if (afterCursor !== undefined && beforeCursor !== undefined) {
    throw new Error('--after-cursor and --before-cursor are mutually exclusive');
  }
  const limit = positive(values.limit, '--limit');
  return { ...(afterCursor !== undefined ? { afterCursor } : {}), ...(beforeCursor !== undefined ? { beforeCursor } : {}), ...(limit !== undefined ? { limit } : {}) };
}

function timeoutMs(values: Record<string, unknown>): number | undefined {
  if (values.timeout === undefined) return undefined;
  const seconds = Number(values.timeout);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('--timeout must be a positive number of seconds');
  return Math.ceil(seconds * 1_000);
}

function occurrenceExitCode(record: AutomationOccurrenceRecord): number {
  switch (record.status) {
    case 'succeeded': return CLI_EXIT_CODE.SUCCESS;
    case 'interrupted':
    case 'cancelled':
    case 'needs_attention': return CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE;
    case 'failed':
    case 'skipped': return CLI_EXIT_CODE.RUN_FAILURE;
    default: return CLI_EXIT_CODE.SERVER_TRANSPORT_FAILURE;
  }
}

function receiptLine(result: { commandId: string; automationId: string; status: string; result?: unknown }): string {
  const applied = result.result as { type?: string; occurrenceId?: string; status?: string } | undefined;
  return `${result.status} · ${applied?.type ?? 'automation command'} · automation ${result.automationId}`
    + `${applied?.occurrenceId ? ` · occurrence ${applied.occurrenceId}` : ''}`
    + `${applied?.status ? ` · ${applied.status}` : ''} · command ${result.commandId}`;
}

export async function runAutomationCli(context: AutomationCliContext): Promise<number> {
  const { api, server, args, values } = context;
  const io = context.io ?? { stdout: process.stdout, stderr: process.stderr };
  const json = values.json === true;
  const [sub, ...rest] = args;
  const client = new AutomationCommandClient(api);

  if (sub === 'list') {
    assertAllowed(values, ['status', 'project', 'after-cursor', 'before-cursor', 'limit', 'json'], 'usage: spaghedag automation list');
    if (rest.length) throw new Error('usage: spaghedag automation list [--status ...] [--project ...] [pagination] [--json]');
    const status = option(values.status);
    if (status && !['active', 'paused', 'completed', 'deleted'].includes(status)) throw new Error('--status is invalid');
    const projectId = option(values.project)
      ? (await projectContext(api, option(values.project)!)).id
      : undefined;
    const view = await api.automations({
      ...(status ? { status: status as AutomationStatus } : {}),
      ...(projectId ? { projectId } : {}), ...pagination(values),
    });
    io.stdout.write(json ? `${JSON.stringify(view)}\n` : formatAutomationListHuman(view));
    return CLI_EXIT_CODE.SUCCESS;
  }

  if (sub === 'show') {
    assertAllowed(values, ['json'], 'usage: spaghedag automation show <automation-id> [definition-revision]');
    const [automationId, revisionRaw, extra] = rest;
    if (!automationId || extra) throw new Error('usage: spaghedag automation show <automation-id> [definition-revision] [--json]');
    if (revisionRaw !== undefined) {
      const revision = positive(revisionRaw, 'definition revision')!;
      const view = await api.automationRevision(automationId, revision);
      io.stdout.write(json ? `${JSON.stringify(view)}\n` : formatAutomationRevisionHuman(view));
    } else {
      const view = await api.automation(automationId);
      io.stdout.write(json ? `${JSON.stringify(view)}\n` : formatAutomationRecordHuman(view));
    }
    return CLI_EXIT_CODE.SUCCESS;
  }

  if (sub === 'preview') {
    assertAllowed(values, ['at', 'cron', 'timezone', 'after', 'count', 'json'], 'usage: spaghedag automation preview');
    if (rest.length) throw new Error('usage: spaghedag automation preview --at ... | --cron ... --timezone ...');
    const after = safeInteger(values.after, '--after');
    const count = positive(values.count, '--count');
    const view = await api.previewAutomationSchedule({
      schedule: scheduleFromValues(values), ...(after !== undefined ? { after } : {}), ...(count !== undefined ? { count } : {}),
    });
    io.stdout.write(json ? `${JSON.stringify(view)}\n` : formatAutomationSchedulePreviewHuman(view));
    return CLI_EXIT_CODE.SUCCESS;
  }

  if (sub === 'create' || sub === 'update') {
    assertAllowed(values, sub === 'create' ? DEFINITION_OPTIONS : DEFINITION_OPTIONS.filter((item) => item !== 'automation-id'), `usage: spaghedag automation ${sub}`);
    const commandId = option(values['command-id']) ?? randomUUID();
    const automationId = sub === 'create'
      ? option(values['automation-id']) ?? derivedUuid(commandId, 'automation')
      : rest[0];
    const name = sub === 'create' ? rest[0] : rest[1];
    const extra = sub === 'create' ? rest[1] : rest[2];
    if (!automationId || extra) {
      throw new Error(`usage: spaghedag automation ${sub} ${sub === 'create' ? '[name]' : '<automation-id> [name]'} --definition-file <json> | schedule/target flags`);
    }
    const definition = await buildDefinition(api, values, name, commandId);
    const executed = await client.execute(automationId, {
      type: sub === 'create' ? 'automation.create' : 'automation.update', definition,
    }, { commandId });
    io.stdout.write(json ? `${JSON.stringify(executed.result)}\n` : `${receiptLine(executed.result)}\n`);
    return executed.result.status === 'pending' ? CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE : CLI_EXIT_CODE.SUCCESS;
  }

  if (sub === 'pause' || sub === 'resume' || sub === 'delete') {
    assertAllowed(values, ['command-id', 'json'], `usage: spaghedag automation ${sub} <automation-id>`);
    const [automationId, extra] = rest;
    if (!automationId || extra) throw new Error(`usage: spaghedag automation ${sub} <automation-id>`);
    const executed = await client.execute(automationId, { type: `automation.${sub}` as 'automation.pause' | 'automation.resume' | 'automation.delete' }, {
      ...(option(values['command-id']) ? { commandId: option(values['command-id']) } : {}),
    });
    io.stdout.write(json ? `${JSON.stringify(executed.result)}\n` : `${receiptLine(executed.result)}\n`);
    return executed.result.status === 'pending' ? CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE : CLI_EXIT_CODE.SUCCESS;
  }

  if (sub === 'run-now') {
    assertAllowed(values, ['command-id', 'wait', 'timeout', 'json'], 'usage: spaghedag automation run-now <automation-id>');
    const [automationId, extra] = rest;
    if (!automationId || extra) throw new Error('usage: spaghedag automation run-now <automation-id> [--wait] [--timeout <seconds>] [--json]');
    const executed = await client.execute(automationId, { type: 'automation.trigger' }, {
      ...(option(values['command-id']) ? { commandId: option(values['command-id']) } : {}),
    });
    const result = executed.result.result;
    if (!result || result.type !== 'automation.triggered') {
      io.stdout.write(json ? `${JSON.stringify(executed.result)}\n` : `${receiptLine(executed.result)}\n`);
      return CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE;
    }
    if (values.wait !== true) {
      io.stdout.write(json ? `${JSON.stringify(executed.result)}\n` : `${receiptLine(executed.result)}\n`);
      return CLI_EXIT_CODE.SUCCESS;
    }
    if (json) io.stdout.write(`${JSON.stringify(executed.result)}\n`);
    else io.stderr.write(`${receiptLine(executed.result)} · waiting for this exact occurrence only\n`);
    const record = await waitForAutomationOccurrence(api, server, result.occurrenceId, {
      ...(timeoutMs(values) !== undefined ? { timeoutMs: timeoutMs(values) } : {}),
      onEvent: (event) => {
        if (event.occurrenceId !== result.occurrenceId) return;
        if (json) io.stdout.write(`${JSON.stringify(event)}\n`);
        else io.stderr.write(`occurrence ${result.occurrenceId} · ${event.payload.type === 'occurrence-state' ? event.payload.status : event.type}\n`);
      },
    });
    io.stdout.write(json ? `${JSON.stringify(record)}\n` : formatAutomationOccurrenceHuman(record));
    return occurrenceExitCode(record);
  }

  if (sub === 'history') {
    assertAllowed(values, ['after-cursor', 'before-cursor', 'limit', 'json'], 'usage: spaghedag automation history <automation-id>');
    const [automationId, extra] = rest;
    if (!automationId || extra) throw new Error('usage: spaghedag automation history <automation-id> [pagination] [--json]');
    const view = await api.automationOccurrences(automationId, pagination(values));
    io.stdout.write(json ? `${JSON.stringify(view)}\n` : formatAutomationOccurrencesHuman(view));
    return CLI_EXIT_CODE.SUCCESS;
  }

  if (sub === 'occurrence') {
    assertAllowed(values, ['json'], 'usage: spaghedag automation occurrence <occurrence-id>');
    const [occurrenceId, extra] = rest;
    if (!occurrenceId || extra) throw new Error('usage: spaghedag automation occurrence <occurrence-id> [--json]');
    const record = await api.automationOccurrence(occurrenceId);
    io.stdout.write(json ? `${JSON.stringify(record)}\n` : formatAutomationOccurrenceHuman(record));
    return CLI_EXIT_CODE.SUCCESS;
  }

  if (sub === 'wait') {
    assertAllowed(values, ['timeout', 'json'], 'usage: spaghedag automation wait <occurrence-id>');
    const [occurrenceId, extra] = rest;
    if (!occurrenceId || extra) throw new Error('usage: spaghedag automation wait <occurrence-id> [--timeout <seconds>] [--json]');
    const record = await waitForAutomationOccurrence(api, server, occurrenceId, {
      ...(timeoutMs(values) !== undefined ? { timeoutMs: timeoutMs(values) } : {}),
      onEvent: (event) => {
        if (event.occurrenceId !== occurrenceId) return;
        if (json) io.stdout.write(`${JSON.stringify(event)}\n`);
        else io.stderr.write(`occurrence ${occurrenceId} · ${event.payload.type === 'occurrence-state' ? event.payload.status : event.type}\n`);
      },
    });
    io.stdout.write(json ? `${JSON.stringify(record)}\n` : formatAutomationOccurrenceHuman(record));
    return occurrenceExitCode(record);
  }

  if (sub === 'cancel') {
    assertAllowed(values, ['command-id', 'json'], 'usage: spaghedag automation cancel <occurrence-id>');
    const [occurrenceId, extra] = rest;
    if (!occurrenceId || extra) throw new Error('usage: spaghedag automation cancel <occurrence-id>');
    const occurrence = await api.automationOccurrence(occurrenceId);
    const executed = await client.execute(occurrence.automationId, { type: 'occurrence.cancel', occurrenceId }, {
      ...(option(values['command-id']) ? { commandId: option(values['command-id']) } : {}),
    });
    io.stdout.write(json ? `${JSON.stringify(executed.result)}\n` : `${receiptLine(executed.result)}\n`);
    return executed.result.status === 'pending' ? CLI_EXIT_CODE.INTERRUPTED_RECOVERABLE : CLI_EXIT_CODE.SUCCESS;
  }

  throw new Error('usage: spaghedag automation list|show|preview|create|update|pause|resume|run-now|delete|history|occurrence|wait|cancel ...');
}

export async function runAutomationNotificationCli(context: AutomationCliContext): Promise<number> {
  const { api, args, values } = context;
  const io = context.io ?? { stdout: process.stdout, stderr: process.stderr };
  const json = values.json === true;
  const client = new AutomationNotificationCommandClient(api);
  const [sub, ...rest] = args;
  if (sub === 'list') {
    assertAllowed(values, ['unread', 'after-cursor', 'before-cursor', 'limit', 'json'], 'usage: spaghedag notification list');
    if (rest.length) throw new Error('usage: spaghedag notification list [--unread] [pagination] [--json]');
    const view = await api.automationNotifications({
      actor: client.actor,
      ...(values.unread === true ? { unreadOnly: true } : {}),
      ...pagination(values),
    });
    io.stdout.write(json ? `${JSON.stringify(view)}\n` : formatAutomationNotificationsHuman(view));
    return CLI_EXIT_CODE.SUCCESS;
  }
  if (sub === 'read') {
    assertAllowed(values, ['command-id', 'json'], 'usage: spaghedag notification read <through-cursor>');
    const [cursorRaw, extra] = rest;
    if (!cursorRaw || extra) throw new Error('usage: spaghedag notification read <through-cursor> [--command-id <uuid>] [--json]');
    const throughCursor = safeInteger(cursorRaw, 'through cursor')!;
    const executed = await client.execute(throughCursor, {
      ...(option(values['command-id']) ? { commandId: option(values['command-id']) } : {}),
    });
    io.stdout.write(json
      ? `${JSON.stringify(executed.result)}\n`
      : `automation inbox read through ${executed.result.throughCursor} · previous ${executed.result.previousCursor} · command ${executed.result.commandId}${executed.result.replayed ? ' · replayed' : ''}\n`);
    return CLI_EXIT_CODE.SUCCESS;
  }
  throw new Error('usage: spaghedag notification list|read ...');
}
