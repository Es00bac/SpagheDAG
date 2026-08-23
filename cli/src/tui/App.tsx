import { randomUUID } from 'node:crypto';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, useApp, useInput, useStdin, useStdout } from 'ink';
import TextInput from 'ink-text-input';
import { Api, ServerError, SERVER_DOWN_MSG } from '../api.js';
import {
  AGENT_PROFILE_COLOR,
  controlReachableAgentProfileBindings,
  formatAgentProfileCatalogHuman,
  formatAgentProfileRevisionHuman,
  formatTaskAgentProfilesHuman,
  frozenTaskAgentProfileRevision,
  preflightAgentProfilesForStart,
} from '../agentProfiles.js';
import {
  AUTOMATION_COLOR,
  formatAutomationListHuman,
  formatAutomationNotificationsHuman,
  formatAutomationOccurrenceHuman,
  formatAutomationOccurrencesHuman,
  formatAutomationRecordHuman,
  formatAutomationRevisionHuman,
  formatAutomationSchedulePreviewHuman,
} from '../automations.js';
import {
  AutomationCommandClient,
  AutomationNotificationCommandClient,
} from '../automationCommands.js';
import { automationDefinitionFromFile } from '../automationCli.js';
import { loadProjectId, saveProjectId } from '../config.js';
import { directGraph } from '../direct.js';
import { editPromptWithConfiguredEditor } from '../editor.js';
import {
  formatTuiInstructionSource,
  formatTuiInstructionSummary,
  parseTuiInstructionArgs,
  parseTuiInstructionsArgs,
  resolveInstructionSourceSpecifier,
} from '../instructions.js';
import {
  EXTENSION_COLOR,
  filterExtensionEntries,
  formatTuiExtensionCatalog,
  formatTuiExtensionDetail,
  formatTuiExtensionInvocations,
  selectionFromStaged,
  stageExtension,
  type StagedExtension,
} from '../extensions.js';
import {
  formatMcpCatalogHuman,
  formatMcpServerHuman,
  MCP_COLOR,
  mcpSelectionFromCatalog,
} from '../mcp.js';
import {
  composedExplicitMcpSelection,
  composedExtensionCandidates,
  formatPluginCatalogHuman,
  formatPluginDetailHuman,
  formatPluginInspectionHuman,
  formatPluginRevisionHuman,
  formatTaskPluginCatalogHuman,
  PLUGIN_COLOR,
  pluginSelectionFromCatalog,
} from '../plugins.js';
import {
  PluginRegistryCommandClient,
  pluginResultEntry,
} from '../pluginCommands.js';
import { resolveProjectSpec } from '../projects.js';
import { wsErrorMessage, type RunStreamHandle } from '../runStream.js';
import { streamTaskEvents, taskEventCursor, validateTaskEventEnvelope } from '../taskEvents.js';
import {
  formatReferenceDraft,
  inferMimeType,
  isNativeImageMimeType,
  MAX_REFERENCES_PER_TURN,
  parseEventReference,
  resolveTaskReferences,
  type ReferenceDraft,
} from '../references.js';
import {
  AmbiguousCommandError,
  formatCommandLookup,
  loadLocalCommand,
  resultRunId,
  TaskCommandClient,
  TaskCommandRejectedError,
} from '../taskCommands.js';
import { formatTaskControlHuman, promptEnqueueResult } from '../taskControl.js';
import {
  formatTaskHookActivationDetailHuman,
  formatTaskHookActivationListHuman,
  formatTaskHookViewHuman,
  HOOK_COLOR,
  safeHookInline,
} from '../hooks.js';
import {
  exactReadySteerTarget,
  formatTaskTurnSteerHuman,
  safeSteerText,
  tuiSteerIntent,
  validateTaskTurnSteerResult,
} from '../steer.js';
import {
  formatTaskContextHuman,
  formatTaskContextRevisionHuman,
  formatTaskGoalDetailHuman,
  formatTaskGoalsHuman,
  formatTaskLineageHuman,
  parseTuiGoalEvidenceSpec,
  validateTaskContextRevisionDetail,
  validateTaskForkResult,
  validateTaskGoalDetail,
  validateTaskGoalRecord,
} from '../taskLifecycle.js';
import {
  defaultTaskExportPath,
  formatTaskLine,
  parseTaskListArgs,
  writeTaskExport,
  type TaskArchiveFilter,
} from '../tasks.js';
import {
  applyTerminalSnapshot,
  forgetTerminalBookmark,
  isTerminalSessionId,
  loadTerminalBookmarks,
  rememberTerminalBookmark,
  resolveTerminalSpecifier,
  routeAttachedTerminalInput,
  sessionFromBookmark,
  terminalViewport,
  TerminalInputQueue,
  withTerminalRequestTimeout,
  type TerminalClientSession,
} from '../terminal.js';
import { formatConsoleOutput, type ConsoleLineStyle } from './display.js';
import {
  expandedEventText,
  normalizeTaskEventEnvelope,
  presentTaskEvent,
  TUI_STAGE_COLORS,
} from './eventView.js';
import { routeApprovalQuickSelect, routeTuiCtrlC } from './inputRouting.js';
import {
  ComposerDraftStore,
  composerScopeKey,
  type ComposerDraft,
  type LockedSteerDraft,
} from './drafts.js';
import {
  appendBoundedLiveText,
  defaultFlowTemplate,
  preferredContinuationSession,
  selectedTaskFromRun,
  TaskEventLru,
  taskStatusIsActive,
  type SelectedTask,
} from './state.js';
import type {
  ExtensionCatalog,
  ExtensionCatalogEntry,
  AgentProfileCatalog,
  Graph,
  AutomationListView,
  AutomationNotificationListView,
  McpCatalog,
  McpSelection,
  PluginCatalog,
  PluginSelection,
  ProjectRecord,
  Provider,
  TaskEventEnvelope,
  TaskCommandIntent,
  TaskReference,
  TaskControlView,
  GoalEvidenceInput,
  TaskGoalBudget,
  TaskGoalState,
  TaskGoalVerificationStatus,
} from '../types.js';

type Mode =
  | { kind: 'direct'; provider: string; model: string; effort?: string }
  | { kind: 'graph'; id: string; name: string };

interface AutomationPanelState {
  title: string;
  lines: string[];
  kind: 'automations' | 'inbox';
}

const AUTOMATION_TUI_COLOR = Object.hasOwn(process.env, 'NO_COLOR') ? undefined : AUTOMATION_COLOR;

const HELP_LINES: Array<[string, string]> = [
  ['/model <provider> <model> [effort]', 'Direct single-model mode (graph built client-side)'],
  ['/graph <name-or-id>', 'load a saved graph or builtin template'],
  ['/graphs · /templates', 'list saved graphs / builtin templates'],
  ['/new [prompt]', 'clear the selected task, optionally starting a fresh one'],
  ['/run <prompt>', 'explicitly start a fresh task (plain prompts continue the selected task)'],
  ['/stop · Ctrl-C', 'stop the current run (Ctrl-C again exits)'],
  ['/recover <run>', 'resume a verified interrupted scheduler frontier'],
  ['/tasks [query] [--archived|--all]', 'list/search tasks (/runs and /sessions aliases)'],
  ['/rename <run> <title>', 'rename a task'],
  ['/pin <run> · /unpin <run>', 'change a task pin'],
  ['/archive <run> · /restore <run>', 'archive or restore a task'],
  ['/export <run> [file] [--force]', 'export a versioned complete task bundle'],
  ['/resume <id>', 'select a task, replay it, and retain its recorded workspace'],
  ['/continue <run> <node> <prompt>', 'legacy idle continuation for the already-selected task'],
  ['/queue <prompt> · /queue list', 'durably enqueue or inspect selected-task prompt work'],
  ['/unqueue <id|position>', 'cancel one immutable queued prompt'],
  ['/queue pause|resume', 'pause or resume selected-task prompt admission'],
  ['/interrupt', 'interrupt the selected task\'s exact active turn'],
  ['/steer <turn> <node> <text>', 'inject text into one exact ready live target; never queues'],
  ['/goal [show [id]]', 'inspect selected-task durable goals and evidence'],
  ['/goal set [required|optional] <objective> [--criteria one | two]', 'create one active durable goal'],
  ['/goal pause|resume|block|complete|cancel <id> [reason]', 'change goal state (queue is unaffected)'],
  ['/goal evidence <id> <event:N|artifact:ID|test|operator-note> <outcome> <summary>', 'add provenance-valid durable evidence'],
  ['/goal verify <id> <pending|verified|failed> [summary]', 'set verification using recorded evidence'],
  ['/goal budget <id> [turns=N input=N output=N elapsed=N]', 'replace budget; blank removes all limits'],
  ['/lineage · /fork [none|active|all]', 'inspect/create latest-boundary isolated child task; not rollback'],
  ['/context [revision-id] · /compact <summary>', 'structural verification + fresh replay; semantics unverified'],
  ['!<command> · !& <command>', 'foreground / detached server PTY in the bound workspace'],
  ['/shell [list|attach|output|detach|kill|label]', 'manage CLI-known server PTY sessions'],
  ['/compose · /editor', 'multiline prompt mode / explicit $VISUAL or $EDITOR handoff'],
  ['/pick [project|task|workflow|model|effort|permission|skill|command|mcp|plugin|profile|automation|inbox]', 'keyboard selection (Ctrl-P palette)'],
  ['/permission <ask|allow|deny|auto>', 'direct-model ACP permission policy'],
  ['/attach <kind> <value>', 'stage file/folder/upload/image/diff/task/event context'],
  ['/attachments · /detach <index|all>', 'inspect or remove staged prompt references'],
  ['/approvals · /approve <id> <option> · /reject <id>', 'handle ACP permission requests (keys 1-9 quick-select the oldest)'],
  ['/event <seq|latest>', 'expand a compact v1 event payload from this attachment'],
  ['/instructions [task-id]', 'inspect ordered frozen instruction provenance'],
  ['/instruction <index|id>', 'expand one source from the last/selected task snapshot'],
  ['/skills [query] · /commands [query]', 'inspect the selected frozen or next-workspace live catalog'],
  ['/skill <id|unique-name> [args]', 'stage one server-resolved skill for the next turn'],
  ['/command <id|unique-name> [args]', 'stage one server-resolved saved command for the next turn'],
  ['/extensions · /unextension <index|all>', 'inspect or remove staged skills/commands'],
  ['/implicit-skills <allow|deny>', 'stage per-turn implicit skill policy (server max applies)'],
  ['/extension <stable-id>', 'inspect selected-task frozen or next-workspace live source/resources'],
  ['/invocations [task-id]', 'inspect durable frozen skill/command invocations'],
  ['/mcp [list|live|show|enabled|none|select|clear]', 'inspect MCP truth or stage next-task selection'],
  ['/unmcp <stable-id|all>', 'remove explicit next-task MCP selection; all selects none'],
  ['/plugins [list|live|enabled|none|select|clear]', 'inspect frozen/live plugin truth or stage next-task selection'],
  ['/plugin show|inspect|install|enable|disable|trust|untrust|delete', 'inspect or mutate the durable live plugin registry'],
  ['/unplugin <stable-id|all>', 'remove explicit next-task plugin selection; all selects none'],
  ['/profiles [live]', 'inspect selected-task frozen bindings or the next-workspace profile library'],
  ['/profile show [--live] <id> [revision]', 'inspect exact profile instructions, requirements, and lane truth'],
  ['/hooks [list [before:N|after:N] [limit]]', 'inspect selected-task frozen hook plan or bounded activations'],
  ['/hook <activation-id>', 'inspect one exact hook activation/run cohort; no retry or waiver'],
  ['/automations [list|show|history|occurrence]', 'open the durable local-host schedule panel'],
  ['/automation create|update|pause|resume|run-now|delete|cancel', 'mutate exact automation/occurrence identities'],
  ['/inbox [list|unread|read]', 'open or advance the local durable automation inbox'],
  ['/command status <id>', 'inspect a durable task-command outbox/receipt'],
  ['/projects', 'list trusted projects'],
  ['/project [use] <id-or-name>', 'select and persist the next fresh task project'],
  ['/cwd <path>', 'set the next fresh task ad-hoc working directory'],
  ['/workspace', 'show selected-task and next-task roots plus active turn / PTY'],
  ['/providers', 'refresh provider status'],
  ['/help · /quit', 'this help / exit'],
];

const TUI_COMMAND_COMPLETIONS = [
  ...HELP_LINES.flatMap(([command]) => {
    const name = command.split(/[ ·<]/, 1)[0];
    return name ? [name] : [];
  }),
  '/runs',
  '/sessions',
  '/approve',
  '/reject',
];
const ATTACH_COMPLETIONS = ['file', 'folder', 'upload', 'image', 'diff', 'task', 'event'];
const PICK_COMPLETIONS = ['project', 'task', 'workflow', 'model', 'effort', 'permission', 'skill', 'command', 'mcp', 'plugin', 'profile', 'automation', 'inbox'];
const SHELL_COMPLETIONS = ['new', 'background', 'run', 'list', 'attach', 'output', 'detach', 'kill', 'label'];
const PERMISSION_COMPLETIONS = ['ask', 'allow', 'deny', 'auto'];
const IMPLICIT_SKILL_COMPLETIONS = ['allow', 'deny'];

function longestCommonPrefix(values: string[]): string {
  if (values.length === 0) return '';
  let prefix = values[0]!;
  for (const value of values.slice(1)) {
    while (prefix && !value.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  return prefix;
}

function insideCompletionRoot(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function completeAttachmentPath(
  value: string,
  workspaceRoot: string | undefined,
): string | undefined {
  const match = value.match(/^\/attach\s+(file|folder|upload|image)\s+([^\r\n]*)$/i);
  if (!match || !workspaceRoot) return undefined;
  const kind = match[1]!.toLocaleLowerCase() as 'file' | 'folder' | 'upload' | 'image';
  const prefix = match[2] ?? '';
  // Project descriptors are deliberately root-relative. Uploads may retain an
  // absolute spelling, but completion still never enumerates outside the bound
  // project or explicit /cwd root.
  if ((kind === 'file' || kind === 'folder') && isAbsolute(prefix)) return undefined;

  let root: string;
  try {
    root = realpathSync(workspaceRoot);
    if (!statSync(root).isDirectory()) return undefined;
  } catch {
    return undefined;
  }

  const separator = prefix.lastIndexOf(sep);
  const directoryPrefix = separator >= 0 ? prefix.slice(0, separator + 1) : '';
  const partial = separator >= 0 ? prefix.slice(separator + 1) : prefix;
  const lexicalDirectory = isAbsolute(prefix)
    ? resolve(directoryPrefix || sep)
    : resolve(root, directoryPrefix || '.');
  if (!insideCompletionRoot(root, lexicalDirectory)) return undefined;

  let directory: string;
  try {
    directory = realpathSync(lexicalDirectory);
  } catch {
    return undefined;
  }
  if (!insideCompletionRoot(root, directory)) return undefined;

  const candidates: Array<{ value: string; directory: boolean }> = [];
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.name.startsWith(partial)) continue;
      if (!partial.startsWith('.') && entry.name.startsWith('.')) continue;
      let canonical: string;
      try {
        canonical = realpathSync(resolve(directory, entry.name));
      } catch {
        continue;
      }
      if (!insideCompletionRoot(root, canonical)) continue;
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(canonical);
      } catch {
        continue;
      }
      const isDirectory = stats.isDirectory();
      const isFile = stats.isFile();
      if (!isDirectory && !isFile) continue;
      if (kind === 'folder' && !isDirectory) continue;
      if (kind === 'image' && isFile && !isNativeImageMimeType(inferMimeType(entry.name))) continue;
      candidates.push({
        value: `${directoryPrefix}${entry.name}${isDirectory ? sep : ''}`,
        directory: isDirectory,
      });
    }
  } catch {
    return undefined;
  }
  candidates.sort((left, right) => {
    if (left.directory !== right.directory) return left.directory ? -1 : 1;
    return left.value.localeCompare(right.value);
  });
  if (candidates.length === 1) {
    const candidate = candidates[0]!;
    return `/attach ${kind} ${candidate.value}${candidate.directory ? '' : ' '}`;
  }
  const common = longestCommonPrefix(candidates.map((candidate) => candidate.value));
  return common.length > prefix.length ? `/attach ${kind} ${common}` : undefined;
}

/** Tab-complete commands, attachment kinds, and root-contained local paths. */
export function completeTuiInput(
  value: string,
  context: { workspaceRoot?: string; extensions?: ExtensionCatalogEntry[] } = {},
): string | undefined {
  if (!value.startsWith('/')) return undefined;
  const path = completeAttachmentPath(value, context.workspaceRoot);
  if (path) return path;
  const attach = value.match(/^\/attach\s+(\S*)$/i);
  if (attach) {
    const partial = attach[1]?.toLocaleLowerCase() ?? '';
    const matches = ATTACH_COMPLETIONS.filter((item) => item.startsWith(partial));
    if (matches.length === 1) return `/attach ${matches[0]} `;
    const prefix = longestCommonPrefix(matches);
    return prefix.length > partial.length ? `/attach ${prefix}` : undefined;
  }
  const argumentCompletion = (
    command: string,
    candidates: string[],
  ): string | undefined => {
    const match = value.match(new RegExp(`^/${command}\\s+(\\S*)$`, 'i'));
    if (!match) return undefined;
    const partial = match[1]?.toLocaleLowerCase() ?? '';
    const matches = candidates.filter((item) => item.startsWith(partial));
    if (matches.length === 1) return `/${command} ${matches[0]} `;
    const prefix = longestCommonPrefix(matches);
    return prefix.length > partial.length ? `/${command} ${prefix}` : undefined;
  };
  const picker = argumentCompletion('pick', PICK_COMPLETIONS);
  if (picker) return picker;
  const shell = argumentCompletion('shell', SHELL_COMPLETIONS);
  if (shell) return shell;
  const permission = argumentCompletion('permission', PERMISSION_COMPLETIONS);
  if (permission) return permission;
  const implicitSkills = argumentCompletion('implicit-skills', IMPLICIT_SKILL_COMPLETIONS);
  if (implicitSkills) return implicitSkills;
  const extensionCompletion = (kind: 'skill' | 'command'): string | undefined => {
    const match = value.match(new RegExp(`^/${kind}\\s+(\\S*)$`, 'i'));
    if (!match || !context.extensions) return undefined;
    const entries = context.extensions.filter((entry) => (
      entry.kind === kind
      && entry.valid
      && entry.enabled
      && entry.userInvocable
      && entry.support !== 'unsupported'
    ));
    const nameCounts = new Map<string, number>();
    for (const entry of entries) {
      const normalized = entry.name.toLocaleLowerCase();
      nameCounts.set(normalized, (nameCounts.get(normalized) ?? 0) + 1);
    }
    const candidates = [...new Set(entries.flatMap((entry) => [
      entry.id,
      ...(nameCounts.get(entry.name.toLocaleLowerCase()) === 1 ? [entry.name] : []),
    ]))];
    if (kind === 'command') candidates.push('status');
    const partial = match[1] ?? '';
    const matches = candidates.filter((candidate) => (
      candidate.toLocaleLowerCase().startsWith(partial.toLocaleLowerCase())
    ));
    if (matches.length === 1) return `/${kind} ${matches[0]} `;
    const prefix = longestCommonPrefix(matches.map((candidate) => candidate.toLocaleLowerCase()));
    return prefix.length > partial.length ? `/${kind} ${prefix}` : undefined;
  };
  const skill = extensionCompletion('skill');
  if (skill) return skill;
  const command = extensionCompletion('command');
  if (command) return command;
  if (/^\/detach\s+a?$/i.test(value)) return '/detach all';
  if (/\s/.test(value)) return undefined;
  const partial = value.toLocaleLowerCase();
  const matches = [...new Set(TUI_COMMAND_COMPLETIONS)].filter((item) => item.startsWith(partial));
  const exact = matches.find((item) => item === partial);
  if (exact) return `${exact} `;
  if (matches.length === 1) return `${matches[0]} `;
  const prefix = longestCommonPrefix(matches);
  return prefix.length > value.length ? prefix : undefined;
}

function modeLabel(mode: Mode | null): string {
  if (!mode) return 'no model selected — /model or /graph';
  return mode.kind === 'direct'
    ? `direct ${mode.provider}/${mode.model}${mode.effort ? ` · ${mode.effort}` : ''}`
    : `graph ${mode.name}`;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

interface PendingApproval {
  taskId: string;
  requestId: string;
  nodeId: string;
  toolCall: unknown;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

type PickerKind = 'category' | 'project' | 'task' | 'workflow' | 'model' | 'effort' | 'permission' | 'skill' | 'command' | 'mcp' | 'plugin' | 'profile' | 'automation' | 'inbox';

export interface PickerOption {
  id: string;
  label: string;
  detail: string;
  command?: string;
  next?: Exclude<PickerKind, 'category'>;
}

interface PickerState {
  kind: PickerKind;
  title: string;
  options: PickerOption[];
  selected: number;
  query: string;
}

export function filterPickerOptions(options: PickerOption[], query: string): PickerOption[] {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return options;
  return options.filter((option) => {
    const searchable = `${option.label}\n${option.detail}\n${option.id}`.toLocaleLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
}

export function updatePickerSearch(
  query: string,
  action: 'append' | 'backspace' | 'escape',
  input = '',
): { query: string; close: boolean } {
  if (action === 'escape') return query ? { query: '', close: false } : { query: '', close: true };
  if (action === 'backspace') {
    const characters = Array.from(query);
    characters.pop();
    return { query: characters.join(''), close: false };
  }
  const printable = Array.from(input).filter((character) => {
    const code = character.charCodeAt(0);
    return code >= 0x20 && code !== 0x7f;
  }).join('');
  return { query: `${query}${printable}`, close: false };
}

export function reasoningLevelsFor(
  providers: Provider[],
  providerId: string,
  modelId: string,
): string[] {
  const provider = providers.find((item) => item.id === providerId);
  return provider?.modelProfiles?.find((item) => item.id === modelId)?.reasoningLevels
    ?? provider?.reasoningLevels
    ?? [];
}

export function modelPickerOptions(providers: Provider[]): PickerOption[] {
  return providers.flatMap((provider) => provider.models.map((model) => {
    const profile = provider.modelProfiles?.find((item) => item.id === model);
    return {
      id: `${provider.id}:${model}`,
      label: `${provider.id}/${profile?.label ?? model}`,
      detail: [
        provider.configured ? 'ready' : 'not configured',
        profile?.strengths?.length ? profile.strengths.join(', ') : 'capabilities not advertised',
        profile?.reasoningLevels?.length ? `reasoning ${profile.reasoningLevels.join('/')}` : 'provider default reasoning',
      ].join(' · '),
      command: `/model ${provider.id} ${model}${profile?.defaultEffort ? ` ${profile.defaultEffort}` : ''}`,
    };
  }));
}

export function mcpPickerOptions(catalog: McpCatalog): PickerOption[] {
  return catalog.entries
    .filter((entry) => entry.enabled && entry.readiness.state === 'ready')
    .map((entry) => ({
      id: entry.serverId,
      label: entry.name,
      detail: `${entry.scope}${entry.projectId ? `:${entry.projectId}` : ''}`
        + ` · ${entry.transport.type} · ${entry.readiness.state}/${entry.readiness.evidence}`
        + ' · configuration evidence only',
      command: `/mcp select ${entry.serverId}`,
    }));
}

export function pluginPickerOptions(catalog: PluginCatalog): PickerOption[] {
  return catalog.entries.filter((entry) => entry.enabled).map((entry) => ({
    id: entry.pluginId,
    label: entry.manifest.name,
    detail: `${entry.scope}${entry.projectId ? `:${entry.projectId}` : ''}`
      + ` · revision ${entry.revisionId} · hook trust ${entry.hookTrust.state}`
      + ' · future-task eligibility only',
    command: `/plugins select ${entry.pluginId}`,
  }));
}

export function agentProfilePickerOptions(catalog: AgentProfileCatalog): PickerOption[] {
  return catalog.entries.filter((entry) => entry.enabled && entry.revision.availability === 'available').map((entry) => ({
    id: entry.profileId,
    label: entry.revision.definition.name,
    detail: `${entry.scope}${entry.projectId ? `:${entry.projectId}` : ''}`
      + ` · ${entry.sourceType}${entry.sourceType === 'plugin' ? '-owned' : ''}`
      + ` · ${entry.revision.definition.modelPolicy.mode === 'inherit'
        ? 'inherit model'
        : `${entry.revision.definition.modelPolicy.provider}/${entry.revision.definition.modelPolicy.model}`}`
      + ' · in-turn node-session lane · output unverified',
    command: `/profile show --live ${entry.profileId}`,
  }));
}

export function automationPickerOptions(view: AutomationListView): PickerOption[] {
  return view.items.map((item) => ({
    id: item.automationId,
    label: item.definition.name,
    detail: `${item.status} · ${item.definition.schedule.kind === 'at'
      ? new Date(item.definition.schedule.at).toISOString()
      : `${item.definition.schedule.expression} ${item.definition.schedule.timezone}`}`
      + ` · next ${item.nextFireAt === undefined ? '—' : new Date(item.nextFireAt).toISOString()}`
      + ' · local host',
    command: `/automations show ${item.automationId}`,
  }));
}

export function automationInboxPickerOptions(view: AutomationNotificationListView): PickerOption[] {
  return view.items.map((event) => ({
    id: event.eventId,
    label: event.payload.type === 'occurrence-state'
      ? `${event.payload.status} · ${event.payload.occurrenceId}`
      : `${event.payload.type} · ${event.automationId}`,
    detail: `cursor ${event.cursor} · ${event.timestamp} · local durable notification`,
    command: event.occurrenceId
      ? `/automations occurrence ${event.occurrenceId}`
      : `/automations show ${event.automationId}`,
  }));
}

export function App({ server }: { server: string }) {
  const { exit } = useApp();
  const { setRawMode } = useStdin();
  const { stdout, write } = useStdout();
  const api = useRef(new Api(server)).current;
  const commandClientRef = useRef<TaskCommandClient | null>(null);
  if (!commandClientRef.current) commandClientRef.current = new TaskCommandClient(api);
  const commands = commandClientRef.current;
  const pluginCommandClientRef = useRef<PluginRegistryCommandClient | null>(null);
  if (!pluginCommandClientRef.current) pluginCommandClientRef.current = new PluginRegistryCommandClient(api);
  const pluginCommands = pluginCommandClientRef.current;
  const automationCommandClientRef = useRef<AutomationCommandClient | null>(null);
  if (!automationCommandClientRef.current) automationCommandClientRef.current = new AutomationCommandClient(api);
  const automationCommands = automationCommandClientRef.current;
  const notificationCommandClientRef = useRef<AutomationNotificationCommandClient | null>(null);
  if (!notificationCommandClientRef.current) {
    notificationCommandClientRef.current = new AutomationNotificationCommandClient(api);
  }
  const notificationCommands = notificationCommandClientRef.current;

  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [automationPanel, setAutomationPanel] = useState<AutomationPanelState | null>(null);
  const [serverDown, setServerDown] = useState(false);
  const [live, setLive] = useState('');
  const [liveNode, setLiveNode] = useState<string | null>(null);
  const [liveColor, setLiveColor] = useState<string>(TUI_STAGE_COLORS.model);
  const [lastSeq, setLastSeq] = useState(0);
  const [mode, setMode] = useState<Mode | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[] | null>(null);
  const [project, setProject] = useState<ProjectRecord | null>(null);
  const [projectIssue, setProjectIssue] = useState<string | null>(
    loadProjectId() ? 'checking the saved project…' : null,
  );
  const [cwd, setCwd] = useState<string | undefined>(undefined);
  const [running, setRunning] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [selectedTask, setSelectedTask] = useState<SelectedTask | null>(null);
  const [taskControl, setTaskControl] = useState<TaskControlView | null>(null);
  const [input, setInput] = useState('');
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [referenceDrafts, setReferenceDrafts] = useState<ReferenceDraft[]>([]);
  const [extensionDrafts, setExtensionDrafts] = useState<StagedExtension[]>([]);
  const [implicitSkills, setImplicitSkills] = useState<'allow' | 'deny'>('allow');
  const [implicitSkillsTouched, setImplicitSkillsTouched] = useState(false);
  const [mcpSelection, setMcpSelection] = useState<McpSelection | undefined>(undefined);
  const [pluginSelection, setPluginSelection] = useState<PluginSelection | undefined>(undefined);
  const [lockedPluginStartCommandId, setLockedPluginStartCommandId] = useState<string | undefined>(undefined);
  const [lockedSteer, setLockedSteer] = useState<LockedSteerDraft | undefined>(undefined);
  const [permissionPolicy, setPermissionPolicy] = useState<'ask' | 'allow' | 'deny' | 'auto'>('ask');
  const [composeLines, setComposeLines] = useState<string[] | null>(null);
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [terminalSessions, setTerminalSessions] = useState<Record<string, TerminalClientSession>>({});
  const [foregroundTerminalId, setForegroundTerminalId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const lastInterruptRef = useRef(0);
  const liveRef = useRef('');
  const liveNodeRef = useRef<string | null>(null);
  const liveColorRef = useRef<string>(TUI_STAGE_COLORS.model);
  const lastSeqRef = useRef(0);
  const streamRef = useRef<RunStreamHandle | null>(null);
  const activeTurnIdRef = useRef<string | null>(null);
  const eventCacheRef = useRef(new TaskEventLru());
  /** Only the last inspected task ID is retained; source content is refetched on demand. */
  const instructionTaskIdRef = useRef<string | null>(null);
  /** Catalog metadata is server-bounded; source and resource bodies are always refetched. */
  const extensionCatalogRef = useRef<ExtensionCatalog | null>(null);
  const extensionCatalogContextRef = useRef<string | null>(null);
  const mcpCatalogRef = useRef<McpCatalog | null>(null);
  const mcpCatalogContextRef = useRef<string | null>(null);
  const pluginCatalogRef = useRef<PluginCatalog | null>(null);
  const pluginCatalogContextRef = useRef<string | null>(null);
  const nodeColorsRef = useRef(new Map<string, string>());
  const listsRef = useRef<{ graphs?: Graph[]; templates?: Graph[] }>({});
  const terminalSessionsRef = useRef<Record<string, TerminalClientSession>>({});
  const selectedTaskRef = useRef<SelectedTask | null>(null);
  const taskControlRef = useRef<TaskControlView | null>(null);
  const draftStoreRef = useRef(new ComposerDraftStore());
  const draftScopeRef = useRef(composerScopeKey({ projectId: loadProjectId() ?? undefined }));
  const composerDraftRef = useRef<ComposerDraft>({
    input: '',
    composeLines: null,
    references: [],
    extensions: [],
    implicitSkills: 'allow',
    implicitSkillsTouched: false,
    mcpSelection: undefined,
    pluginSelection: undefined,
    lockedPluginStartCommandId: undefined,
    lockedSteer: undefined,
  });
  const inputQueueRef = useRef(new TerminalInputQueue());
  const probeInFlightRef = useRef(new Map<string, Promise<TerminalClientSession | undefined>>());
  const submissionRef = useRef(false);

  const addLine = (text: string, opts: ConsoleLineStyle = {}) => {
    // Ink's write API keeps history above the live region without retaining an
    // ever-growing React Static tree. Remote text is sanitized before trusted
    // local SGR styling is applied.
    write(formatConsoleOutput(text, opts));
  };
  const addLines = (lines: string[], opts: ConsoleLineStyle = {}) => {
    for (const line of lines) addLine(line, opts);
  };
  const applyComposerDraft = (draft: ComposerDraft) => {
    composerDraftRef.current = draft;
    setInput(draft.input);
    setComposeLines(draft.composeLines);
    setReferenceDrafts(draft.references);
    setExtensionDrafts(draft.extensions);
    setImplicitSkills(draft.implicitSkills);
    setImplicitSkillsTouched(draft.implicitSkillsTouched);
    setMcpSelection(draft.mcpSelection);
    setPluginSelection(draft.pluginSelection);
    setLockedPluginStartCommandId(draft.lockedPluginStartCommandId);
    setLockedSteer(draft.lockedSteer);
  };
  const stageMcpSelection = (selection: McpSelection | undefined) => {
    composerDraftRef.current = {
      ...composerDraftRef.current,
      ...(selection ? { mcpSelection: selection } : { mcpSelection: undefined }),
    };
    setMcpSelection(selection);
  };
  const stagePluginSelection = (selection: PluginSelection | undefined) => {
    if (composerDraftRef.current.lockedPluginStartCommandId) {
      throw new Error(
        `plugin-bound task start ${composerDraftRef.current.lockedPluginStartCommandId} has an uncertain outcome; retry its exact frozen draft before changing plugin selection`,
      );
    }
    composerDraftRef.current = {
      ...composerDraftRef.current,
      ...(selection ? { pluginSelection: selection } : { pluginSelection: undefined }),
    };
    setPluginSelection(selection);
  };
  const switchComposerScope = (nextScope: string) => {
    if (nextScope === draftScopeRef.current) return;
    const next = draftStoreRef.current.switch(
      draftScopeRef.current,
      composerDraftRef.current,
      nextScope,
    );
    draftScopeRef.current = nextScope;
    applyComposerDraft(next);
  };
  const selectTask = (task: SelectedTask | null) => {
    if (task?.id !== selectedTaskRef.current?.id) {
      switchComposerScope(composerScopeKey(
        task
          ? { taskId: task.id }
          : cwd
            ? { cwd }
            : project
              ? { projectId: project.id }
              : {},
      ));
      instructionTaskIdRef.current = null;
      extensionCatalogRef.current = null;
      extensionCatalogContextRef.current = null;
      mcpCatalogRef.current = null;
      mcpCatalogContextRef.current = null;
      pluginCatalogRef.current = null;
      pluginCatalogContextRef.current = null;
      taskControlRef.current = null;
      setTaskControl(null);
    }
    selectedTaskRef.current = task;
    setSelectedTask(task);
  };

  useEffect(() => {
    composerDraftRef.current = {
      input,
      composeLines,
      references: referenceDrafts,
      extensions: extensionDrafts,
      implicitSkills,
      implicitSkillsTouched,
      ...(mcpSelection ? { mcpSelection } : {}),
      ...(pluginSelection ? { pluginSelection } : {}),
      ...(lockedPluginStartCommandId ? { lockedPluginStartCommandId } : {}),
      ...(lockedSteer ? { lockedSteer } : {}),
    };
  }, [composeLines, extensionDrafts, implicitSkills, implicitSkillsTouched, input, lockedPluginStartCommandId, lockedSteer, mcpSelection, pluginSelection, referenceDrafts]);
  const terminalWriteIsAmbiguous = (error: unknown) => !(
    error instanceof ServerError
    && error.status !== undefined
    && error.status >= 400
    && error.status < 500
  );

  const refreshProviders = async () => {
    try {
      const list = await api.providers();
      setProviders(list);
      setServerDown(false);
    } catch {
      setServerDown(true);
    }
  };

  const refreshProjects = async (): Promise<ProjectRecord[]> => {
    const list = await api.projects();
    setProjects(list);
    const configuredId = loadProjectId();
    if (configuredId) {
      const configured = list.find((item) => item.id === configuredId) ?? null;
      setProject(configured);
      setProjectIssue(
        configured ? null : `saved project ${configuredId} is unavailable; select /project or use /cwd`,
      );
    } else {
      setProject(null);
      setProjectIssue(null);
    }
    return list;
  };

  const refreshTaskControl = async (taskId: string): Promise<TaskControlView> => {
    const control = await api.taskControl(taskId);
    if (control.taskId !== taskId) throw new Error('server returned control state for a different task');
    if (selectedTaskRef.current?.id === taskId) {
      taskControlRef.current = control;
      setTaskControl(control);
      activeTurnIdRef.current = control.activeTurn?.turnId ?? null;
      const active = control.activeTurn !== undefined;
      setRunning(active);
      setRunId(active ? taskId : null);
      const selected = selectedTaskRef.current;
      if (selected) {
        const status = active ? 'running' : selected.status;
        selectTask({ ...selected, ...(status ? { status } : {}) });
      }
    }
    return control;
  };

  useEffect(() => {
    addLine('SpagheDAG CLI — type /help for commands', { dimColor: true });
    void refreshProviders();
    void refreshProjects().catch(() => undefined);
    try {
      const restored = Object.fromEntries(
        loadTerminalBookmarks().map((bookmark) => [bookmark.id, sessionFromBookmark(bookmark)]),
      );
      terminalSessionsRef.current = restored;
      setTerminalSessions(restored);
    } catch (error) {
      addLine(`private PTY registry could not be loaded: ${error instanceof Error ? error.message : String(error)}`, {
        color: 'red',
      });
    }
    return () => {
      streamRef.current?.close();
      for (const session of Object.values(terminalSessionsRef.current)) session.projector?.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadLists = async (): Promise<{ graphs: Graph[]; templates: Graph[] }> => {
    if (!listsRef.current.graphs || !listsRef.current.templates) {
      const [graphs, templates] = await Promise.all([api.graphs(), api.templates()]);
      listsRef.current = { graphs, templates };
    }
    return { graphs: listsRef.current.graphs!, templates: listsRef.current.templates! };
  };

  const replaceTerminalSessions = (
    update: (current: Record<string, TerminalClientSession>) => Record<string, TerminalClientSession>,
  ) => {
    setTerminalSessions((current) => {
      const next = update(current);
      terminalSessionsRef.current = next;
      return next;
    });
  };

  const persistTerminal = (session: TerminalClientSession) => {
    try {
      rememberTerminalBookmark({
        id: session.id,
        cwd: session.cwd,
        label: session.label,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      });
    } catch (error) {
      addLine(`PTY ${session.id.slice(0, 8)} is live but its private bookmark was not saved: ${error instanceof Error ? error.message : String(error)}`, {
        color: 'yellow',
      });
    }
  };

  const registerTerminalSnapshot = async (
    snapshot: Awaited<ReturnType<Api['terminalOutput']>>,
    label?: string,
    requestedCursor = 0,
  ): Promise<TerminalClientSession> => {
    const existing = terminalSessionsRef.current[snapshot.id];
    const now = new Date();
    const base = existing ?? sessionFromBookmark({
      id: snapshot.id,
      cwd: snapshot.cwd,
      label: label ?? `${basename(snapshot.cwd) || 'workspace'} PTY`,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    let next = await applyTerminalSnapshot(base, snapshot, now, {
      requestedCursor,
      cols: Math.max(20, Math.min(400, stdout.columns || 100)),
      rows: Math.max(5, Math.min(200, (stdout.rows || 30) - 8)),
    });
    const shouldNotifyExit = snapshot.exited
      && existing?.status !== 'exited'
      && !existing?.exitNotified;
    if (shouldNotifyExit) next = { ...next, exitNotified: true };
    replaceTerminalSessions((current) => ({ ...current, [next.id]: next }));
    if (!existing) persistTerminal(next);
    if (shouldNotifyExit) {
      addLine(
        `PTY ${next.id.slice(0, 8)} exited · code ${next.exitCode ?? '?'}${next.signal === undefined ? '' : ` · signal ${next.signal}`}`,
        { color: next.exitCode === 0 ? 'green' : 'yellow' },
      );
    }
    return next;
  };

  const probeTerminal = async (
    id: string,
    options: { quiet?: boolean; fromStart?: boolean } = {},
  ): Promise<TerminalClientSession | undefined> => {
    const inFlight = probeInFlightRef.current.get(id);
    if (inFlight) return inFlight;
    const operation = (async (): Promise<TerminalClientSession | undefined> => {
    const current = terminalSessionsRef.current[id];
    const requestedCursor = options.fromStart ? 0 : current?.cursor ?? 0;
    try {
      const snapshot = await withTerminalRequestTimeout(
        (signal) => api.terminalOutput(id, requestedCursor, signal),
      );
      return await registerTerminalSnapshot(snapshot, current?.label, requestedCursor);
    } catch (error) {
      const status = error instanceof ServerError && error.status === 404 ? 'stale' : 'error';
      if (current) {
        const next = {
          ...current,
          status,
          error: error instanceof Error ? error.message : String(error),
          updatedAt: new Date().toISOString(),
        } satisfies TerminalClientSession;
        replaceTerminalSessions((sessions) => ({ ...sessions, [id]: next }));
        if (!options.quiet && current.status !== status) {
          addLine(
            status === 'stale'
              ? `PTY ${id.slice(0, 8)} is stale: the server no longer knows this session`
              : `PTY ${id.slice(0, 8)} probe failed: ${next.error}`,
            { color: status === 'stale' ? 'yellow' : 'red' },
          );
        }
      } else if (!options.quiet) {
        addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
      }
      return undefined;
    }
    })();
    probeInFlightRef.current.set(id, operation);
    void operation.finally(() => {
      if (probeInFlightRef.current.get(id) === operation) probeInFlightRef.current.delete(id);
    }).catch(() => undefined);
    return operation;
  };

  const startTerminal = async (detached: boolean, command?: string) => {
    const root = selectedTaskRef.current?.cwd ?? cwd ?? project?.root;
    if (!root) {
      addLine('server PTY refused: select a trusted /project or set an explicit /cwd first', {
        color: 'red',
      });
      return;
    }
    try {
      const requestedCursor = 0;
      const snapshot = await withTerminalRequestTimeout(
        (signal) => api.createTerminal(
          root,
          Math.max(20, Math.min(400, stdout.columns || 100)),
          30,
          signal,
        ),
      );
      const session = await registerTerminalSnapshot(
        snapshot,
        `${basename(root) || 'workspace'} PTY ${Object.keys(terminalSessionsRef.current).length + 1}`,
        requestedCursor,
      );
      inputQueueRef.current.clear(session.id);
      if (command?.trim()) {
        await inputQueueRef.current.enqueue(
          session.id,
          () => withTerminalRequestTimeout(
            (signal) => api.terminalInput(session.id, `${command.trim()}\r`, signal),
          ),
          { ambiguous: terminalWriteIsAmbiguous },
        );
      }
      if (!detached) setForegroundTerminalId(session.id);
      addLine(
        `${detached ? 'detached' : 'foreground'} server PTY ${session.id} · ${session.cwd}`
          + `${command?.trim() ? ' · command submitted (session remains interactive)' : ''}`,
        { color: TUI_STAGE_COLORS.provider },
      );
    } catch (error) {
      addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
    }
  };

  const openEditorDraft = (seed?: string) => {
    const initial = seed ?? (
      composeLines === null
        ? input
        : [...composeLines, ...(input ? [input] : [])].join('\n')
    );
    try {
      const edited = editPromptWithConfiguredEditor(initial, {
        setRawMode,
        cwd: selectedTaskRef.current?.cwd ?? cwd ?? project?.root,
      });
      setComposeLines(edited ? edited.split('\n') : []);
      setInput('');
      addLine('editor draft returned to multiline composer · review, then type .send', {
        color: TUI_STAGE_COLORS.plan,
      });
    } catch (error) {
      addLine(`editor handoff failed: ${error instanceof Error ? error.message : String(error)}`, {
        color: 'red',
      });
    }
  };

  const loadApplicableExtensionCatalog = async (
    options: { live?: boolean } = {},
  ): Promise<ExtensionCatalog> => {
    const selected = selectedTaskRef.current;
    let catalog: ExtensionCatalog;
    let context: string;
    if (selected && !options.live) {
      catalog = await api.taskExtensions(selected.id);
      if (catalog.taskId !== selected.id) {
        throw new Error('server returned an extension catalog for a different task');
      }
      context = `task:${selected.id}`;
    } else if (cwd) {
      catalog = await api.extensions({ cwd });
      context = `cwd:${cwd}`;
    } else if (project) {
      catalog = await api.extensions({ projectId: project.id });
      context = `project:${project.id}`;
    } else {
      throw new Error(
        selected
          ? 'the selected task catalog was bypassed, but the next workspace is unbound; use /project or /cwd'
          : 'no selected task or next workspace; use /resume <run-id>, /project, or /cwd first',
      );
    }
    if ((!selected || options.live) && pluginSelection && pluginSelection.mode !== 'none') {
      const livePlugins = project
        ? await api.pluginCatalog(project.id)
        : await api.pluginCatalog();
      catalog = composedExtensionCandidates(catalog, livePlugins, pluginSelection);
      pluginCatalogRef.current = livePlugins;
      pluginCatalogContextRef.current = project ? `project:${project.id}` : `cwd:${cwd}:user-scope-only`;
    }
    extensionCatalogRef.current = catalog;
    extensionCatalogContextRef.current = context;
    return catalog;
  };

  const loadApplicableMcpCatalog = async (
    options: { live?: boolean } = {},
  ): Promise<McpCatalog> => {
    const selected = selectedTaskRef.current;
    let catalog: McpCatalog;
    let context: string;
    if (selected && !options.live) {
      catalog = await api.taskMcp(selected.id);
      context = `task:${selected.id}`;
    } else if (cwd) {
      // An ad-hoc cwd has no logical project identity, so only user-scoped
      // entries are visible. Never guess a project from the filesystem path.
      catalog = await api.mcpCatalog();
      context = `cwd:${cwd}:user-scope-only`;
    } else if (project) {
      catalog = await api.mcpCatalog(project.id);
      context = `project:${project.id}`;
    } else {
      throw new Error(
        selected
          ? 'the frozen task snapshot was bypassed, but the next workspace is unbound; use /project or /cwd'
          : 'no selected task or next workspace; use /resume <run-id>, /project, or /cwd first',
      );
    }
    mcpCatalogRef.current = catalog;
    mcpCatalogContextRef.current = context;
    return catalog;
  };

  const loadLivePluginCatalog = async (): Promise<PluginCatalog> => {
    let catalog: PluginCatalog;
    let context: string;
    if (cwd) {
      catalog = await api.pluginCatalog();
      context = `cwd:${cwd}:user-scope-only`;
    } else if (project) {
      catalog = await api.pluginCatalog(project.id);
      context = `project:${project.id}`;
    } else {
      throw new Error('no next-task workspace; use /project or /cwd before inspecting/staging live plugins');
    }
    pluginCatalogRef.current = catalog;
    pluginCatalogContextRef.current = context;
    return catalog;
  };

  const openPicker = async (kind: PickerKind = 'category') => {
    try {
      let title: string = kind;
      let options: PickerOption[] = [];
      if (kind === 'category') {
        title = 'command palette';
        options = (['project', 'task', 'workflow', 'model', 'effort', 'permission', 'skill', 'command', 'mcp', 'plugin', 'profile', 'automation', 'inbox'] as const).map((next) => ({
          id: next,
          label: next,
          detail: `choose ${next}`,
          next,
        }));
      } else if (kind === 'project') {
        title = 'trusted project';
        const list = projects ?? await refreshProjects();
        options = list.map((item) => ({
          id: item.id,
          label: item.name,
          detail: `${item.root}${item.branch ? ` · ${item.branch}` : ''}`,
          command: `/project use ${item.id}`,
        }));
      } else if (kind === 'task') {
        title = 'durable task';
        const list = await api.runs({ archived: 'all' });
        options = list.map((item) => ({
          id: item.id,
          label: item.title || String(item.prompt ?? '').slice(0, 70) || item.id,
          detail: `${String(item.status ?? 'unknown')} · ${item.id}`,
          command: `/resume ${item.id}`,
        }));
      } else if (kind === 'workflow') {
        title = 'workflow / template';
        const { graphs, templates } = await loadLists();
        options = [...graphs, ...templates].map((item) => ({
          id: item.id,
          label: item.name,
          detail: item.builtin ? 'builtin template' : 'saved workflow',
          command: `/graph ${item.id}`,
        }));
      } else if (kind === 'model') {
        title = 'direct model';
        const list = providers ?? await api.providers();
        if (!providers) setProviders(list);
        options = modelPickerOptions(list);
      } else if (kind === 'effort') {
        title = 'reasoning effort';
        if (mode?.kind !== 'direct') throw new Error('select a direct model before choosing reasoning effort');
        const list = providers ?? await api.providers();
        const levels = reasoningLevelsFor(list, mode.provider, mode.model);
        options = [
          {
            id: 'default',
            label: 'provider default',
            detail: `${mode.provider}/${mode.model}`,
            command: `/model ${mode.provider} ${mode.model}`,
          },
          ...levels.map((effort) => ({
            id: effort,
            label: effort,
            detail: `${mode.provider}/${mode.model} reasoning`,
            command: `/model ${mode.provider} ${mode.model} ${effort}`,
          })),
        ];
      } else if (kind === 'permission') {
        title = 'direct-model permission policy';
        options = (['plan', 'ask', 'auto', 'full'] as const).map((mode) => ({
          id: mode,
          label: mode === 'plan'
            ? 'Plan — read-only, no file changes'
            : mode === 'ask'
              ? 'Ask before changes'
              : mode === 'auto'
                ? 'Auto — approve safe actions, escalate risky'
                : 'Full access — run with fewer confirmations',
          detail: mode === 'plan'
            ? 'deny privileged ACP tools'
            : mode === 'ask'
              ? 'ask before privileged ACP tools'
              : mode === 'auto'
                ? 'native auto where available, otherwise falls back to ask'
                : 'allow ACP tools within server policy',
          command: `/permission ${mode === 'plan' ? 'deny' : mode === 'full' ? 'allow' : mode}`,
        }));
      } else if (kind === 'skill' || kind === 'command') {
        title = `${kind} catalog`;
        const catalog = await loadApplicableExtensionCatalog();
        options = filterExtensionEntries(catalog, kind).map((entry) => ({
          id: entry.id,
          label: entry.name,
          detail: [
            entry.scope,
            entry.sourceFormat,
            entry.trust,
            entry.support,
            entry.valid ? 'valid' : 'INVALID',
            entry.enabled ? 'enabled' : 'DISABLED',
            entry.description,
          ].filter(Boolean).join(' · '),
          command: `/${kind} ${entry.id}`,
        }));
      } else if (kind === 'mcp') {
        if (selectedTaskRef.current) {
          throw new Error('MCP selection is next-task-only; use /new before opening the MCP picker');
        }
        title = 'next-task MCP server';
        const catalog = await loadApplicableMcpCatalog({ live: true });
        options = mcpPickerOptions(catalog);
      } else if (kind === 'plugin') {
        if (selectedTaskRef.current) {
          throw new Error('plugin selection is next-task-only; use /new before opening the plugin picker');
        }
        title = 'next-task plugin';
        options = pluginPickerOptions(await loadLivePluginCatalog());
      } else if (kind === 'profile') {
        title = 'Agent Profile library (view-only; graph mounts are edited in the graph workspace)';
        const catalog = await api.agentProfileCatalog(project?.id);
        options = agentProfilePickerOptions(catalog);
      } else if (kind === 'automation') {
        title = 'durable automation';
        options = automationPickerOptions(await api.automations());
      } else if (kind === 'inbox') {
        title = 'automation inbox';
        options = automationInboxPickerOptions(await api.automationNotifications({
          actor: notificationCommands.actor, unreadOnly: true,
        }));
      }
      if (options.length === 0) throw new Error(`no ${title} choices are available`);
      setPicker({ kind, title, options, selected: 0, query: '' });
    } catch (error) {
      addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
    }
  };

  const stagePickerOption = (option: PickerOption) => {
    if (option.next) {
      void openPicker(option.next);
      return;
    }
    if (!option.command) return;
    setPicker(null);
    setInput(option.command);
    addLine(`staged from picker: ${option.command} · Enter confirms`, {
      color: TUI_STAGE_COLORS.routing,
      dimColor: true,
    });
  };

  const resolveApprovalOption = async (requestId: string, optionId: string): Promise<void> => {
    const approval = approvals.find((item) => item.requestId === requestId);
    if (!approval) throw new Error(`pending approval ${requestId} is not attached to this TUI`);
    const command = await commands.forTask(approval.taskId, {
      type: 'approval.resolve',
      requestId,
      optionId,
    });
    addLine(`approval ${requestId} resolved · command ${command.envelope.commandId}`, {
      color: 'green',
    });
  };

  useInput((_ch, key) => {
    if (foregroundTerminalId) {
      const session = terminalSessionsRef.current[foregroundTerminalId];
      const decision = routeAttachedTerminalInput(session?.status, _ch, key);
      if (decision.action === 'detach') {
        setForegroundTerminalId(null);
        addLine(
          decision.reason === 'inactive'
            ? `PTY ${foregroundTerminalId.slice(0, 8)} is not active; detached`
            : `detached PTY ${foregroundTerminalId.slice(0, 8)} · session remains server-side`,
          decision.reason === 'inactive' ? { dimColor: true } : { color: 'yellow' },
        );
      } else if (decision.action === 'input') {
        void inputQueueRef.current.enqueue(
          foregroundTerminalId,
          () => withTerminalRequestTimeout(
            (signal) => api.terminalInput(foregroundTerminalId, decision.data, signal),
          ),
          { ambiguous: terminalWriteIsAmbiguous },
        ).catch((error: unknown) => {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        });
        if (decision.interrupt) {
          addLine(`ETX sent to PTY ${foregroundTerminalId.slice(0, 8)} · Ctrl-] detaches`, {
            color: 'yellow',
          });
        }
      }
      // Attached PTY mode is an absolute input boundary. The pure routing
      // decision is always handled, so task stop/application exit cannot run.
      return;
    }

    const controlC = key.ctrl && _ch.toLocaleLowerCase() === 'c';
    if (picker) {
      if (controlC) {
        setPicker(null);
        addLine('picker closed; prompt draft preserved', { dimColor: true });
        return;
      }
      const filtered = filterPickerOptions(picker.options, picker.query);
      if (key.escape) {
        const edited = updatePickerSearch(picker.query, 'escape');
        if (edited.close) setPicker(null);
        else setPicker({ ...picker, query: edited.query, selected: 0 });
      } else if (key.backspace || key.delete) {
        const edited = updatePickerSearch(picker.query, 'backspace');
        setPicker({ ...picker, query: edited.query, selected: 0 });
      } else if (key.upArrow) {
        if (filtered.length > 0) {
          setPicker({
            ...picker,
            selected: (picker.selected - 1 + filtered.length) % filtered.length,
          });
        }
      } else if (key.downArrow) {
        if (filtered.length > 0) {
          setPicker({ ...picker, selected: (picker.selected + 1) % filtered.length });
        }
      } else if (key.return) {
        const option = filtered[picker.selected];
        if (option) stagePickerOption(option);
      } else if (_ch && !key.ctrl && !key.meta && !key.tab) {
        const edited = updatePickerSearch(picker.query, 'append', _ch);
        if (edited.query !== picker.query) setPicker({ ...picker, query: edited.query, selected: 0 });
      }
      return;
    }
    const quickSelect = routeApprovalQuickSelect(
      _ch,
      approvals,
      composeLines === null && input.length === 0,
    );
    if (quickSelect.action === 'resolve') {
      void resolveApprovalOption(quickSelect.requestId, quickSelect.optionId).catch((error: unknown) => {
        addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
      });
      return;
    }
    if (quickSelect.action === 'unavailable') {
      addLine(
        `oldest pending approval has ${quickSelect.optionCount} option(s); use /approve <request-id> <option-id> to choose explicitly`,
        { color: 'yellow' },
      );
      return;
    }
    if (key.ctrl && _ch === 'p') {
      if (composeLines !== null) {
        addLine('command palette unavailable during multiline composition; draft preserved', {
          color: 'yellow',
        });
        return;
      }
      void openPicker('category');
      return;
    }
    if (key.ctrl && _ch === 'e') {
      openEditorDraft();
      return;
    }
    if (key.tab) {
      const completed = completeTuiInput(input, {
        workspaceRoot: selectedTaskRef.current?.cwd ?? cwd ?? project?.root,
        ...(extensionCatalogRef.current ? { extensions: extensionCatalogRef.current.entries } : {}),
      });
      if (completed) setInput(completed);
      return;
    }
    if (!controlC) return;
    const now = Date.now();
    const decision = routeTuiCtrlC({
      pickerOpen: false,
      composerOpen: submissionRef.current || composeLines !== null || input.length > 0,
      running,
      taskId: runId,
    }, now, lastInterruptRef.current);
    if (decision.action === 'preserve-composer') {
      addLine(
        submissionRef.current
          ? 'task dispatch is in flight · draft remains retained until acceptance'
          : composeLines !== null
          ? 'multiline draft and current line preserved · use .cancel to discard it'
          : 'prompt draft preserved · clear it explicitly before Ctrl-C can stop/exit',
        { color: 'yellow' },
      );
      return;
    }
    if (decision.action === 'close-picker') return;
    if (decision.action === 'exit') {
      streamRef.current?.close();
      exit();
      return;
    }
    lastInterruptRef.current = decision.nextInterruptAt;
    void api.taskControl(decision.taskId).then(async (control) => {
      const turn = control.activeTurn;
      if (!turn) throw new Error(`task ${decision.taskId} has no active turn`);
      if (control.capabilities.interruptMode === 'unsupported') {
        throw new Error(`turn interruption is unsupported for node ${turn.nodeId}`);
      }
      const command = await commands.forTask(decision.taskId, {
        type: 'turn.interrupt',
        turnId: turn.turnId,
      }, undefined, control.taskRevision);
      addLine(
        `interrupt requested for exact turn ${turn.turnId} · command ${command.envelope.commandId} · Ctrl-C again to exit`,
        { color: 'yellow' },
      );
    }).then(
      undefined,
      (err: unknown) =>
        addLine(
          `${err instanceof Error ? err.message : String(err)} · Ctrl-C again to exit`,
          { color: 'red' },
        ),
    );
  });

  const terminalSessionKey = Object.keys(terminalSessions).sort().join(',');
  useEffect(() => {
    if (!terminalSessionKey) return;
    let cancelled = false;
    const timers = new Map<string, NodeJS.Timeout>();
    const poll = async (id: string) => {
      if (cancelled) return;
      const session = terminalSessionsRef.current[id];
      if (!session || session.status === 'exited' || session.status === 'stale') return;
      await probeTerminal(id, { quiet: true });
      if (cancelled) return;
      const current = terminalSessionsRef.current[id];
      if (!current || current.status === 'exited' || current.status === 'stale') return;
      timers.set(id, setTimeout(() => void poll(id), id === foregroundTerminalId ? 150 : 1_000));
    };
    for (const id of terminalSessionKey.split(',')) void poll(id);
    return () => {
      cancelled = true;
      for (const timer of timers.values()) clearTimeout(timer);
    };
    // IDs and foreground cadence are the only lifecycle dependencies; cursors live in the ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalSessionKey, foregroundTerminalId]);

  useEffect(() => {
    if (!foregroundTerminalId) return;
    const resize = () => {
      const cols = Math.max(20, Math.min(400, stdout.columns || 100));
      const rows = Math.max(5, Math.min(200, (stdout.rows || 30) - 8));
      terminalSessionsRef.current[foregroundTerminalId]?.projector?.resize(cols, rows);
      void withTerminalRequestTimeout(
        (signal) => api.resizeTerminal(foregroundTerminalId, cols, rows, signal),
      ).catch(() => undefined);
    };
    resize();
    stdout.on('resize', resize);
    return () => {
      stdout.off('resize', resize);
    };
  }, [api, foregroundTerminalId, stdout]);

  const flushLive = (opts: ConsoleLineStyle = {}) => {
    if (liveRef.current) {
      addLine(liveRef.current, { color: liveColorRef.current, ...opts });
      liveRef.current = '';
      setLive('');
    }
  };

  const onTaskEnvelope = (envelope: TaskEventEnvelope, taskId: string) => {
    eventCacheRef.current.set(envelope);
    lastSeqRef.current = envelope.seq;
    setLastSeq(envelope.seq);
    const event = normalizeTaskEventEnvelope(envelope);
    const presentation = presentTaskEvent(envelope, event);

    if (presentation.flushLive) flushLive();

    if (presentation.liveNode !== undefined) {
      const nextNode = presentation.liveNode;
      if (
        presentation.appendText !== undefined &&
        nextNode !== null &&
        liveNodeRef.current !== null &&
        liveNodeRef.current !== nextNode
      ) {
        flushLive();
      }
      liveNodeRef.current = nextNode;
      setLiveNode(nextNode);
    }

    if (presentation.liveColor) {
      const node = presentation.liveNode;
      if (node) nodeColorsRef.current.set(node, presentation.liveColor);
      const nextColor = (node ? nodeColorsRef.current.get(node) : undefined) ?? presentation.liveColor;
      liveColorRef.current = nextColor;
      setLiveColor(nextColor);
    }

    for (const line of presentation.lines) addLine(line.text, line);

    if (presentation.appendText !== undefined) {
      const node = presentation.liveNode;
      const cachedColor = node ? nodeColorsRef.current.get(node) : undefined;
      if (cachedColor && cachedColor !== liveColorRef.current) {
        liveColorRef.current = cachedColor;
        setLiveColor(cachedColor);
      }
      const bounded = appendBoundedLiveText(liveRef.current, presentation.appendText);
      for (const chunk of bounded.flushed) addLine(chunk, { color: liveColorRef.current });
      liveRef.current = bounded.tail;
      setLive(bounded.tail);
    }

    const raw = event as Record<string, unknown>;
    if (event.type === 'approval-request') {
      const requestId = typeof raw.requestId === 'string' ? raw.requestId : '';
      const nodeId = typeof raw.nodeId === 'string' ? raw.nodeId : 'runtime';
      const options = Array.isArray(raw.options)
        ? raw.options.flatMap((candidate) => {
            const option = recordOf(candidate);
            return typeof option.optionId === 'string'
              ? [{
                  optionId: option.optionId,
                  name: typeof option.name === 'string' ? option.name : option.optionId,
                  kind: typeof option.kind === 'string' ? option.kind : 'choice',
                }]
              : [];
          })
        : [];
      if (requestId) {
        setApprovals((items) => [
          ...items.filter((item) => item.requestId !== requestId),
          {
            taskId,
            requestId,
            nodeId,
            toolCall: raw.toolCall,
            options,
          },
        ]);
      }
    } else if (event.type === 'approval-resolved' && typeof raw.requestId === 'string') {
      setApprovals((items) => items.filter((item) => item.requestId !== raw.requestId));
    }
    if (event.type === 'prompt-queue' && raw.action === 'admitted' && typeof raw.turnId === 'string') {
      activeTurnIdRef.current = raw.turnId;
      setRunning(true);
      setRunId(taskId);
    } else if (event.type === 'turn-state' && typeof raw.turnId === 'string') {
      activeTurnIdRef.current = raw.turnId;
      setRunning(true);
      setRunId(taskId);
    } else if (event.type === 'turn-end' && typeof raw.turnId === 'string') {
      if (activeTurnIdRef.current === raw.turnId) {
        activeTurnIdRef.current = null;
        setRunning(false);
        setRunId(null);
      }
    }
    if (['prompt-queue', 'queue-state', 'turn-state', 'turn-control', 'turn-end'].includes(event.type)) {
      void refreshTaskControl(taskId).catch((error: unknown) => {
        addLine(`control refresh failed: ${error instanceof Error ? error.message : String(error)}`, {
          color: 'yellow',
          dimColor: true,
        });
      });
    }
    // A historical task can contain several run-end envelopes. The v1 server
    // closes only after the complete replay (or the live terminal event), so
    // attachment state is settled exclusively by handle.done below.
  };

  const attachRunStream = (id: string, afterSeq = 0, activeTurn = true) => {
    const previous = streamRef.current;
    streamRef.current = null;
    previous?.close();
    eventCacheRef.current.clear();
    nodeColorsRef.current.clear();
    lastSeqRef.current = afterSeq;
    setLastSeq(afterSeq);
    activeTurnIdRef.current = null;
    setRunning(activeTurn);
    setRunId(activeTurn ? id : null);
    lastInterruptRef.current = 0;
    void refreshTaskControl(id).catch((error: unknown) => {
      addLine(`could not load task control state: ${error instanceof Error ? error.message : String(error)}`, {
        color: 'yellow',
      });
    });
    let handle: RunStreamHandle;
    handle = streamTaskEvents(
      server,
      id,
      (envelope) => onTaskEnvelope(envelope, id),
      (err) => addLine(wsErrorMessage(err), { color: 'red' }),
      {
        afterSeq,
        onReconnect: (attempt, delayMs) => {
          addLine(`v1 stream disconnected · after seq ${lastSeqRef.current} · reconnecting in ${delayMs}ms (attempt ${attempt})`, {
            color: 'yellow',
          });
        },
      },
    );
    streamRef.current = handle;
    void handle.done.then(() => {
      // Ignore completion of a stream that was replaced by another command.
      if (streamRef.current !== handle) return;
      flushLive();
      streamRef.current = null;
      if (selectedTaskRef.current?.id === id) {
        activeTurnIdRef.current = null;
        setRunning(false);
        setRunId(null);
      }
      lastInterruptRef.current = 0;
      liveNodeRef.current = null;
      setLiveNode(null);
      setApprovals([]);
      void api.run(id).then(async (run) => {
        if (selectedTaskRef.current?.id !== id) return;
        const taskProjects = await api.projects(true);
        if (selectedTaskRef.current?.id === id) selectTask(selectedTaskFromRun(run, taskProjects));
      }).catch(() => undefined);
    });
  };

  const startRun = async (prompt: string): Promise<boolean> => {
    let chosenMode = mode;
    if (!chosenMode) {
      // Web parity: a plain first prompt starts on the same default adaptive
      // flow the web console seeds; explicit /model and /graph still override.
      try {
        const { templates } = await loadLists();
        const initial = defaultFlowTemplate(templates);
        if (!initial) throw new Error('this server advertises no builtin flow templates');
        chosenMode = { kind: 'graph', id: initial.id, name: initial.name };
        setMode(chosenMode);
        addLine(
          `no /model or /graph chosen · starting on the default flow ${initial.name} (${initial.id})`,
          { dimColor: true },
        );
      } catch (error) {
        addLine(
          `could not load the default flow: ${error instanceof Error ? error.message : String(error)}`
            + ' · pick a target first: /model <provider> <model> [effort] or /graph <name-or-id>',
          { color: 'yellow' },
        );
        return false;
      }
    }
    const resolvedMode = chosenMode;
    if (!cwd && !project) {
      addLine(
        `${projectIssue ?? 'workspace is unbound'}; select a trusted /project or set an explicit /cwd before running`,
        { color: 'red' },
      );
      return false;
    }
    const workspace = cwd
      ? { cwd }
      : { projectId: project!.id };
    let payload: Omit<Extract<TaskCommandIntent, { type: 'task.start' }>, 'type'> =
      resolvedMode.kind === 'direct'
        ? { graph: directGraph(resolvedMode.provider, resolvedMode.model, resolvedMode.effort, permissionPolicy), prompt, ...workspace }
        : { graphId: resolvedMode.id, prompt, ...workspace };
    let id: string;
    let commandId: string;
    let stagedMcp: McpSelection | undefined;
    let stagedPlugins: PluginSelection | undefined;
    let capturedMcpDigest: string | undefined;
    let capturedPluginDigest: string | undefined;
    let capturedAgentProfileDigest: string | undefined;
    try {
      const stagedDraft = composerDraftRef.current;
      const drafts = stagedDraft.references;
      const stagedExtensions = stagedDraft.extensions;
      stagedMcp = stagedDraft.mcpSelection;
      stagedPlugins = stagedDraft.pluginSelection;
      if (stagedMcp) payload = { ...payload, mcp: stagedMcp };
      if (stagedPlugins) payload = { ...payload, plugins: stagedPlugins };
      let command: import('../taskCommands.js').ExecutedCommand;
      if (stagedDraft.lockedPluginStartCommandId) {
        const local = loadLocalCommand(stagedDraft.lockedPluginStartCommandId);
        if (!local || local.envelope.intent.type !== 'task.start'
          || (!local.envelope.intent.plugins && !local.envelope.intent.agentProfiles)) {
          throw new Error(`locked catalog-bound task start ${stagedDraft.lockedPluginStartCommandId} is unavailable or invalid`);
        }
        command = await commands.start(local.envelope.intent, stagedDraft.lockedPluginStartCommandId);
        stagedMcp = local.envelope.intent.mcp;
        stagedPlugins = local.envelope.intent.plugins;
      } else {
        const hasExtensionControl = stagedExtensions.length > 0 || stagedDraft.implicitSkillsTouched;
        let graphForProfilePreflight = resolvedMode.kind === 'direct'
          ? payload.graph
          : [...(listsRef.current.graphs ?? []), ...(listsRef.current.templates ?? [])]
              .find((item) => item.id === resolvedMode.id);
        if (!graphForProfilePreflight && resolvedMode.kind === 'graph') {
          const lists = await loadLists();
          graphForProfilePreflight = [...lists.graphs, ...lists.templates]
            .find((item) => item.id === resolvedMode.id);
        }
        if (!graphForProfilePreflight) {
          throw new Error('selected graph is no longer visible; choose it again before exact Agent Profile preflight');
        }
        const reachableProfiles = controlReachableAgentProfileBindings(graphForProfilePreflight);
        if (reachableProfiles.length > 0) {
          const profileCatalog = await api.agentProfileCatalog(project?.id);
          const profileSelection = await preflightAgentProfilesForStart(
            graphForProfilePreflight,
            profileCatalog,
            (profileId, revisionId) => api.agentProfileRevision(profileId, revisionId, project?.id),
          );
          if (!profileSelection) throw new Error('Agent Profile preflight unexpectedly returned no selection');
          let selectedPluginIds = new Set<string>();
          if (stagedPlugins?.mode === 'explicit') selectedPluginIds = new Set(stagedPlugins.pluginIds);
          else if (stagedPlugins?.mode === 'enabled') {
            selectedPluginIds = new Set((await loadLivePluginCatalog()).enabledPluginIds);
          }
          for (const { nodeId, reference } of profileSelection.bindings) {
            const profileEntry = profileCatalog.entries.find((entry) => entry.profileId === reference.profileId);
            if (profileEntry?.revision.source.type === 'plugin'
              && !selectedPluginIds.has(profileEntry.revision.source.pluginId)) {
              throw new Error(
                `Agent Profile ${reference.profileId} on node ${nodeId} is plugin-owned; `
                + `stage /plugins select ${profileEntry.revision.source.pluginId} (or /plugins enabled) before running`,
              );
            }
          }
          payload = {
            ...payload,
            agentProfiles: { expectedCatalogDigest: profileSelection.expectedCatalogDigest },
          };
          addLine(
            `Agent Profile preflight · ${profileSelection.bindings.length} control-reachable model/review binding(s)`
              + ` · catalog ${profileSelection.expectedCatalogDigest}`,
            { color: AGENT_PROFILE_COLOR, dimColor: true },
          );
        }
        const stableCommandId = drafts.length > 0 || hasExtensionControl || stagedPlugins || payload.agentProfiles
          ? randomUUID()
          : undefined;
        if (hasExtensionControl) {
          const catalog = await loadApplicableExtensionCatalog({ live: true });
          payload = {
            ...payload,
            extensions: selectionFromStaged(catalog, stagedExtensions, stagedDraft.implicitSkills),
          };
        }
        if (drafts.length > 0) {
          const resolved = await resolveTaskReferences(api, drafts, {
            commandId: stableCommandId!,
            ...(project && !cwd ? { project } : {}),
            ...(cwd ? { workspace: { root: cwd, label: 'explicit TUI cwd' } } : {}),
            ...(cwd
              ? { localBase: cwd }
              : project
                ? { localBase: project.root }
                : {}),
          });
          payload = { ...payload, references: resolved.references };
          for (const upload of resolved.uploads) {
            addLine(`uploaded ${upload.name} · ${upload.size} bytes · ${upload.uploadId}`, {
              color: TUI_STAGE_COLORS.profile,
              dimColor: true,
            });
          }
        }
        command = await commands.start({ type: 'task.start', ...payload }, stableCommandId);
      }
      id = resultRunId(command);
      commandId = command.envelope.commandId;
      const startResult = command.result.result && typeof command.result.result === 'object'
        ? command.result.result as { mcpDigest?: unknown; pluginDigest?: unknown; agentProfileDigest?: unknown }
        : undefined;
      capturedMcpDigest = typeof startResult?.mcpDigest === 'string'
        ? startResult.mcpDigest
        : undefined;
      capturedPluginDigest = typeof startResult?.pluginDigest === 'string'
        ? startResult.pluginDigest
        : undefined;
      capturedAgentProfileDigest = typeof startResult?.agentProfileDigest === 'string'
        ? startResult.agentProfileDigest
        : undefined;
    } catch (err) {
      if (err instanceof AmbiguousCommandError
        && (composerDraftRef.current.pluginSelection || payload.agentProfiles)) {
        composerDraftRef.current = {
          ...composerDraftRef.current,
          lockedPluginStartCommandId: err.commandId,
        };
        setLockedPluginStartCommandId(err.commandId);
        addLine(
          `catalog-bound draft locked to uncertain task.start ${err.commandId}; retry Enter sends only that exact durable envelope`,
          { color: payload.agentProfiles ? AGENT_PROFILE_COLOR : PLUGIN_COLOR, bold: true },
        );
      }
      addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
      return false;
    }
    if (composerDraftRef.current.references.length > 0) setReferenceDrafts([]);
    if (composerDraftRef.current.extensions.length > 0) setExtensionDrafts([]);
    composerDraftRef.current = {
      ...composerDraftRef.current,
      input: '',
      composeLines: null,
      references: [],
      extensions: [],
      pluginSelection: undefined,
      lockedPluginStartCommandId: undefined,
    };
    setPluginSelection(undefined);
    setLockedPluginStartCommandId(undefined);
    addLine(
      `run ${id} · command ${commandId} · MCP ${stagedMcp?.mode ?? 'server-default enabled'}`
        + `${stagedMcp?.expectedCatalogDigest ? ` bound to source catalog ${stagedMcp.expectedCatalogDigest}` : ' captured at admission'}`
        + `${capturedMcpDigest ? ` · frozen digest ${capturedMcpDigest}` : ''}`
        + ` · plugins ${stagedPlugins?.mode ?? 'default none'}`
        + `${stagedPlugins && stagedPlugins.mode !== 'none' ? ` bound to ${stagedPlugins.expectedCatalogDigest}` : ''}`
        + `${capturedPluginDigest ? ` · frozen plugin digest ${capturedPluginDigest}` : ''}`
        + `${capturedAgentProfileDigest ? ` · frozen Agent Profile digest ${capturedAgentProfileDigest}` : ''}`,
      { dimColor: true },
    );
    selectTask({
      id,
      status: 'running',
      cwd: cwd ?? project!.root,
      projectAvailable: true,
      ...(cwd || !project ? {} : {
        projectId: project.id,
        projectName: project.name,
      }),
    });
    attachRunStream(id, 0, true);
    return true;
  };

  const continueSelectedTask = async (prompt: string): Promise<boolean> => {
    const selected = selectedTaskRef.current;
    if (!selected) return startRun(prompt);
    try {
      const control = await refreshTaskControl(selected.id);
      let nodeId = control.activeTurn?.nodeId;
      let backend = 'queued session';
      if (!nodeId) {
        const sessions = await api.acpSessions(selected.id);
        const session = preferredContinuationSession(sessions);
        if (!session) {
          throw new Error(
            `selected task ${selected.id} has no usable ACP session; use /new <prompt> or /run <prompt> for a fresh task`,
          );
        }
        nodeId = session.nodeId;
        backend = session.backend;
      }
      const drafts = referenceDrafts;
      const stagedExtensions = extensionDrafts;
      const hasExtensionControl = stagedExtensions.length > 0 || implicitSkillsTouched;
      const stableCommandId = drafts.length > 0 || hasExtensionControl ? randomUUID() : undefined;
      const extensions = hasExtensionControl
        ? selectionFromStaged(await loadApplicableExtensionCatalog(), stagedExtensions, implicitSkills)
        : undefined;
      let references: TaskReference[] | undefined;
      if (drafts.length > 0) {
        const taskProject = selected.projectId
          ? (await api.projects(true)).find((item) => item.id === selected.projectId)
          : undefined;
        const resolved = await resolveTaskReferences(api, drafts, {
          commandId: stableCommandId!,
          ...(taskProject ? { project: taskProject } : {
            workspace: { root: selected.cwd, label: `task ${selected.id}` },
          }),
          localBase: selected.cwd,
        });
        references = resolved.references;
        for (const upload of resolved.uploads) {
          addLine(`uploaded ${upload.name} · ${upload.size} bytes · ${upload.uploadId}`, {
            color: TUI_STAGE_COLORS.profile,
            dimColor: true,
          });
        }
      }
      const command = await commands.forTask(selected.id, {
        type: 'prompt.enqueue',
        nodeId,
        prompt,
        ...(references?.length ? { references } : {}),
        ...(extensions ? { extensions } : {}),
      }, stableCommandId, control.taskRevision);
      const queued = promptEnqueueResult(command.result);
      if (drafts.length > 0) setReferenceDrafts([]);
      if (stagedExtensions.length > 0) setExtensionDrafts([]);
      composerDraftRef.current = {
        ...composerDraftRef.current,
        input: '',
        composeLines: null,
        references: [],
        extensions: [],
      };
      selectTask({ ...selected, status: control.activeTurn || control.queue.admission === 'eligible' ? 'running' : selected.status });
      addLine(
        `queued prompt ${queued.queueItemId} · position ${queued.position} · node ${nodeId}`
          + ` · ${backend} · command ${command.envelope.commandId}`,
        { color: TUI_STAGE_COLORS.input },
      );
      if (!streamRef.current) attachRunStream(selected.id, lastSeqRef.current, control.activeTurn !== undefined);
      void refreshTaskControl(selected.id).catch(() => undefined);
      return true;
    } catch (error) {
      addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
      return false;
    }
  };

  const showTasks = async (query = '', archived: TaskArchiveFilter = false) => {
    const [runs, taskProjects] = await Promise.all([
      api.runs({ ...(query.trim() ? { q: query.trim() } : {}), archived }),
      api.projects(true),
    ]);
    if (!Array.isArray(runs) || runs.length === 0) {
      const scope = archived === true ? 'archived tasks' : archived === 'all' ? 'tasks' : 'active tasks';
      addLine(query ? `(no ${scope} match "${query}")` : `(no ${scope})`, {
        dimColor: true,
      });
      return;
    }
    const scope = archived === true ? 'archived' : archived === 'all' ? 'active + archived' : 'active';
    addLine(`tasks · ${scope}`, { color: 'cyan', bold: true });
    addLine('   status      title · project · id', { dimColor: true });
    for (const run of runs.slice(0, 50)) addLine(formatTaskLine(run, taskProjects));
    addLine('★ pinned · A archived', { dimColor: true });
  };

  const mutateTask = async (
    id: string,
    intent: Exclude<TaskCommandIntent, { type: 'task.start' }>,
    verb: string,
  ) => {
    const command = await commands.forTask(id, intent);
    const value = command.result.result;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`command ${command.envelope.commandId} returned no task summary`);
    }
    const updated = value as Parameters<typeof formatTaskLine>[0];
    const taskProjects = await api.projects(true);
    addLine(
      `${verb}: ${formatTaskLine(updated, taskProjects)} · command ${command.envelope.commandId}`,
      { color: 'green' },
    );
    await showTasks();
  };

  const orderedTerminalSessions = (): TerminalClientSession[] =>
    Object.values(terminalSessionsRef.current)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));

  const terminalForSpec = async (spec: string): Promise<TerminalClientSession> => {
    try {
      return resolveTerminalSpecifier(orderedTerminalSessions(), spec);
    } catch (knownError) {
      // Only a complete canonical ID can intentionally attach a server PTY
      // absent from this CLI's private registry. Never reinterpret a typo or
      // ambiguous prefix as a server request.
      if (!isTerminalSessionId(spec)) throw knownError;
      const snapshot = await withTerminalRequestTimeout(
        (signal) => api.terminalOutput(spec, 0, signal),
      );
      return await registerTerminalSnapshot(snapshot, `${basename(snapshot.cwd) || 'workspace'} PTY`, 0);
    }
  };

  const showTerminalSessions = async () => {
    const known = orderedTerminalSessions();
    if (known.length === 0) {
      addLine('(no CLI-known server PTY sessions; the server has no global list route)', {
        dimColor: true,
      });
      return;
    }
    await Promise.all(known.map((session) => probeTerminal(session.id, { quiet: true })));
    addLine('CLI-known server PTYs · probed now (not a server-global inventory)', {
      color: TUI_STAGE_COLORS.provider,
      bold: true,
    });
    orderedTerminalSessions().forEach((session, index) => {
      const exit = session.status === 'exited'
        ? ` · exit ${session.exitCode ?? '?'}${session.signal === undefined ? '' : ` signal ${session.signal}`}`
        : '';
      addLine(
        `  ${index + 1}. ${session.label} · ${session.status}${exit} · cursor ${session.cursor}`,
        { color: session.status === 'running' ? 'green' : session.status === 'stale' ? 'yellow' : undefined },
      );
      addLine(`     ${session.id} · ${session.cwd}`, { dimColor: true });
    });
  };

  const forgetTerminal = (id: string) => {
    try {
      forgetTerminalBookmark(id);
    } catch (error) {
      addLine(`PTY bookmark cleanup failed: ${error instanceof Error ? error.message : String(error)}`, {
        color: 'yellow',
      });
    }
    terminalSessionsRef.current[id]?.projector?.dispose();
    inputQueueRef.current.clear(id);
    replaceTerminalSessions((current) => Object.fromEntries(
      Object.entries(current).filter(([sessionId]) => sessionId !== id),
    ));
    if (foregroundTerminalId === id) setForegroundTerminalId(null);
  };

  const doCommand = async (cmdline: string) => {
    const [cmd, ...rest] = cmdline.slice(1).split(/\s+/);
    const arg = rest.join(' ');
    switch ((cmd ?? '').toLowerCase()) {
      case 'help':
        for (const [c, d] of HELP_LINES) addLine(`  ${c.padEnd(36)} ${d}`, { dimColor: true });
        break;
      case 'quit':
      case 'exit':
        streamRef.current?.close();
        exit();
        break;
      case 'compose':
        setComposeLines(arg ? [arg] : []);
        setInput('');
        addLine('multiline composer active · Enter adds a line · .send · .undo · .editor · .cancel', {
          color: TUI_STAGE_COLORS.plan,
        });
        break;
      case 'editor':
        openEditorDraft(arg);
        break;
      case 'pick': {
        const requested = (rest[0]?.toLocaleLowerCase() || 'category') as PickerKind;
        if (rest[1] || !['category', 'project', 'task', 'workflow', 'model', 'effort', 'permission', 'skill', 'command', 'mcp', 'plugin', 'profile', 'automation', 'inbox'].includes(requested)) {
          addLine('usage: /pick [project|task|workflow|model|effort|permission|skill|command|mcp|plugin|profile|automation|inbox]', { color: 'yellow' });
          break;
        }
        await openPicker(requested);
        break;
      }
      case 'permission': {
        const [policy, extra] = rest;
        if (!policy || extra || !['ask', 'allow', 'deny', 'auto'].includes(policy)) {
          addLine('usage: /permission <ask|allow|deny|auto>', { color: 'yellow' });
          break;
        }
        setPermissionPolicy(policy as 'ask' | 'allow' | 'deny' | 'auto');
        addLine(`next fresh direct-model permission policy: ${policy}`
          + `${selectedTaskRef.current ? '; selected-task continuation retains its recorded session policy' : ''}`, {
          color: 'green',
        });
        break;
      }
      case 'workspace': {
        const selected = selectedTaskRef.current;
        const nextRoot = cwd ?? project?.root;
        addLine(
          `selected task: ${selected ? `${selected.id} · ${selected.status ?? 'unknown'}\nselected immutable root: ${selected.cwd}` : 'none'}`
            + `\nnext task root: ${nextRoot ?? `UNBOUND${projectIssue ? ` · ${projectIssue}` : ''}`}`
            + `\nnext task source: ${cwd ? 'explicit /cwd' : project ? `trusted project ${project.name} (${project.id})` : 'none'}`
            + `\nactive turn: ${activeTurnIdRef.current ?? 'none'} · task: ${runId ?? 'none'} · foreground PTY: ${foregroundTerminalId ?? 'none'}`,
          { color: selected || nextRoot ? TUI_STAGE_COLORS.profile : 'red' },
        );
        break;
      }
      case 'shell': {
        const [sub, ...shellArgs] = rest;
        if (!sub || sub === 'new') {
          await startTerminal(false, shellArgs.join(' '));
          break;
        }
        if (sub === '-b' || sub === 'background') {
          await startTerminal(true, shellArgs.join(' '));
          break;
        }
        if (sub === 'run') {
          const detached = shellArgs[0] === '-b';
          const command = (detached ? shellArgs.slice(1) : shellArgs).join(' ').trim();
          if (!command) {
            addLine('usage: /shell run [-b] <command>', { color: 'yellow' });
            break;
          }
          await startTerminal(detached, command);
          break;
        }
        if (sub === 'list') {
          await showTerminalSessions();
          break;
        }
        if (sub === 'detach') {
          if (!foregroundTerminalId) addLine('(no foreground PTY)', { dimColor: true });
          else {
            addLine(`detached PTY ${foregroundTerminalId.slice(0, 8)} · session remains server-side`, {
              color: 'yellow',
            });
            setForegroundTerminalId(null);
          }
          break;
        }
        if (sub === 'attach') {
          const [spec, extra] = shellArgs;
          if (!spec || extra) {
            addLine('usage: /shell attach <id|index>', { color: 'yellow' });
            break;
          }
          try {
            const selected = await terminalForSpec(spec);
            const current = await probeTerminal(selected.id, { fromStart: selected.cursor === 0 });
            if (!current || current.status === 'stale') throw new Error(`PTY ${selected.id} is stale`);
            setForegroundTerminalId(current.id);
            persistTerminal(current);
            addLine(`attached server PTY ${current.id} · Ctrl-] detaches · Ctrl-C sends ETX`, {
              color: TUI_STAGE_COLORS.provider,
            });
          } catch (error) {
            addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
          }
          break;
        }
        if (sub === 'output') {
          const [spec, extra] = shellArgs;
          if (!spec || extra) {
            addLine('usage: /shell output <id|index>', { color: 'yellow' });
            break;
          }
          try {
            const selected = await terminalForSpec(spec);
            const current = await probeTerminal(selected.id);
            if (!current) throw new Error(`PTY ${selected.id} could not be read`);
            addLine(`PTY ${current.label} · ${current.status} · cursor ${current.cursor}`, {
              color: TUI_STAGE_COLORS.provider,
              bold: true,
            });
            addLine(terminalViewport(current.output, 24) || '(no captured output)', { dimColor: true });
          } catch (error) {
            addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
          }
          break;
        }
        if (sub === 'kill') {
          const [spec, extra] = shellArgs;
          if (!spec || extra) {
            addLine('usage: /shell kill <id|index|all>', { color: 'yellow' });
            break;
          }
          try {
            const targets = spec === 'all'
              ? orderedTerminalSessions()
              : [await terminalForSpec(spec)];
            for (const target of targets) {
              try {
                await withTerminalRequestTimeout(
                  (signal) => api.closeTerminal(target.id, signal),
                );
              } catch (error) {
                if (!(error instanceof ServerError && error.status === 404)) throw error;
              }
              forgetTerminal(target.id);
              addLine(`closed/forgot PTY ${target.id}`, { color: 'yellow' });
            }
          } catch (error) {
            addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
          }
          break;
        }
        if (sub === 'label') {
          const [spec, ...labelParts] = shellArgs;
          const label = labelParts.join(' ').trim();
          if (!spec || !label || label.length > 120) {
            addLine('usage: /shell label <id|index> <label up to 120 chars>', { color: 'yellow' });
            break;
          }
          try {
            const selected = await terminalForSpec(spec);
            const next = { ...selected, label, updatedAt: new Date().toISOString() };
            replaceTerminalSessions((current) => ({ ...current, [next.id]: next }));
            persistTerminal(next);
            addLine(`PTY ${next.id.slice(0, 8)} label: ${label}`, { color: 'green' });
          } catch (error) {
            addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
          }
          break;
        }
        addLine('usage: /shell [new|-b|run|list|attach|output|detach|kill|label] …', {
          color: 'yellow',
        });
        break;
      }
      case 'model': {
        const [provider, model, effort] = rest;
        if (!provider || !model) {
          addLine('usage: /model <provider> <model> [effort]', { color: 'yellow' });
          break;
        }
        if (providers && !providers.some((p) => p.id === provider)) {
          addLine(`warning: unknown provider "${provider}" (known: ${providers.map((p) => p.id).join(', ')})`, { color: 'yellow' });
        } else if (providers) {
          const p = providers.find((x) => x.id === provider);
          if (p && !p.configured) {
            addLine(`warning: ${provider} is not configured; it remains selectable but task start will fail until configured`, {
              color: 'yellow',
            });
          }
          if (p && p.models.length > 0 && !p.models.includes(model)) {
            addLine(`warning: "${model}" not in ${provider} models (${p.models.join(', ')})`, { color: 'yellow' });
          }
          const levels = reasoningLevelsFor(providers, provider, model);
          if (effort && levels.length > 0 && !levels.includes(effort)) {
            addLine(`warning: reasoning "${effort}" is not advertised for ${provider}/${model} (${levels.join(', ')})`, {
              color: 'yellow',
            });
          }
        }
        setMode({ kind: 'direct', provider, model, ...(effort ? { effort } : {}) });
        addLine(`next fresh task mode: direct ${provider}/${model}${effort ? ` · effort ${effort}` : ''}`
          + `${selectedTaskRef.current ? '; plain prompts still continue the selected task session' : ''}`, {
          color: 'green',
        });
        break;
      }
      case 'graph': {
        if (!arg) {
          addLine('usage: /graph <name-or-id> (see /graphs and /templates)', { color: 'yellow' });
          break;
        }
        try {
          const { graphs, templates } = await loadLists();
          const needle = arg.toLowerCase();
          const g = [...graphs, ...templates].find(
            (x) => x.id === arg || x.name.toLowerCase() === needle,
          );
          if (!g) {
            addLine(`no graph or template matches "${arg}"`, { color: 'red' });
            break;
          }
          setMode({ kind: 'graph', id: g.id, name: g.name });
          addLine(`next fresh task mode: graph ${g.name} (${g.id})`
            + `${selectedTaskRef.current ? '; plain prompts still continue the selected task session' : ''}`, {
            color: 'green',
          });
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'graphs':
      case 'templates': {
        try {
          const { graphs, templates } = await loadLists();
          const list = cmd === 'graphs' ? graphs : templates;
          if (list.length === 0) addLine(`(no ${cmd})`, { dimColor: true });
          for (const g of list) {
            addLine(`  ${g.id.padEnd(24)} ${g.name}${g.builtin ? ' (builtin)' : ''}`);
            if (cmd === 'templates' && g.preset) {
              addLine(`    ${g.preset.summary} [${g.preset.cost} usage · ${g.preset.learning} learning]`, { dimColor: true });
            }
          }
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'run':
        if (!arg) {
          addLine('usage: /run <prompt>', { color: 'yellow' });
          break;
        }
        if (selectedTaskRef.current) selectTask(null);
        return await startRun(arg);
      case 'new': {
        if (arg) {
          if (selectedTaskRef.current) selectTask(null);
          return await startRun(arg);
        }
        streamRef.current?.close();
        streamRef.current = null;
        activeTurnIdRef.current = null;
        selectTask(null);
        eventCacheRef.current.clear();
        nodeColorsRef.current.clear();
        lastSeqRef.current = 0;
        setLastSeq(0);
        setLive('');
        liveRef.current = '';
        setLiveNode(null);
        liveNodeRef.current = null;
        addLine('selected task cleared · the next plain prompt starts a fresh task in the next-task workspace', {
          color: 'green',
        });
        return true;
      }
      case 'attach': {
        const kind = rest[0]?.toLocaleLowerCase();
        const values = rest.slice(1);
        let draft: ReferenceDraft | undefined;
        try {
          switch (kind) {
            case 'file':
            case 'folder': {
              const path = values.join(' ').trim();
              if (!path) throw new Error(`usage: /attach ${kind} <project-path>`);
              draft = { kind, path };
              break;
            }
            case 'upload':
            case 'image': {
              const path = values.join(' ').trim();
              if (!path) throw new Error(`usage: /attach ${kind} <local-file>`);
              draft = { kind: 'upload', path, imageOnly: kind === 'image' };
              break;
            }
            case 'diff': {
              let mode: 'working' | 'staged' | 'both' = 'both';
              let pathParts = values;
              if (values[0] && ['working', 'staged', 'both'].includes(values[0])) {
                mode = values[0] as typeof mode;
                pathParts = values.slice(1);
              }
              const path = pathParts.join(' ').trim();
              draft = { kind: 'git_diff', mode, ...(path && path !== '.' ? { path } : {}) };
              break;
            }
            case 'task': {
              if (values.length !== 1 || !values[0]) {
                throw new Error('usage: /attach task <task-id> (bounded whole-task snapshot)');
              }
              draft = { kind: 'task', taskId: values[0] };
              break;
            }
            case 'event': {
              const parsed = values.length === 2
                ? parseEventReference(`${values[0]}:${values[1]}`)
                : values.length === 1
                  ? parseEventReference(values[0]!)
                  : undefined;
              if (!parsed) throw new Error('usage: /attach event <task-id> <positive-seq>');
              draft = { kind: 'event', ...parsed };
              break;
            }
            default:
              throw new Error('usage: /attach file|folder|upload|image|diff|task|event <value>');
          }
          if (referenceDrafts.length >= MAX_REFERENCES_PER_TURN) {
            throw new Error(`at most ${MAX_REFERENCES_PER_TURN} references may be staged`);
          }
          if (!draft) throw new Error('reference could not be staged');
          setReferenceDrafts((current) => [...current, draft!]);
          addLine(`staged reference ${referenceDrafts.length + 1}: ${formatReferenceDraft(draft)}`, {
            color: TUI_STAGE_COLORS.profile,
          });
          if (draft.kind === 'task') {
            addLine('    snapshot policy: server-bounded transcript through dispatch time + final output', {
              color: TUI_STAGE_COLORS.profile,
              dimColor: true,
            });
          }
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'attachments':
      case 'refs':
        if (referenceDrafts.length === 0) {
          addLine('(no staged references)', { dimColor: true });
        } else {
          addLine(`staged prompt references · ${referenceDrafts.length}/${MAX_REFERENCES_PER_TURN}`, {
            color: TUI_STAGE_COLORS.profile,
            bold: true,
          });
          referenceDrafts.forEach((draft, index) => {
            addLine(`  ${index + 1}. ${formatReferenceDraft(draft)}`, {
              color: TUI_STAGE_COLORS.profile,
            });
          });
          addLine('These are sent only within this draft scope on the next /run or selected-task prompt.', { dimColor: true });
        }
        break;
      case 'detach': {
        const spec = rest[0]?.toLocaleLowerCase();
        if (!spec || rest[1]) {
          addLine('usage: /detach <index|all>', { color: 'yellow' });
          break;
        }
        if (spec === 'all') {
          const count = referenceDrafts.length;
          setReferenceDrafts([]);
          addLine(`cleared ${count} staged reference${count === 1 ? '' : 's'}`, { dimColor: true });
          break;
        }
        const index = Number(spec);
        if (!Number.isSafeInteger(index) || index < 1 || index > referenceDrafts.length) {
          addLine(`reference index must be between 1 and ${referenceDrafts.length || 1}`, {
            color: 'yellow',
          });
          break;
        }
        const removed = referenceDrafts[index - 1]!;
        setReferenceDrafts((current) => current.filter((_item, itemIndex) => itemIndex !== index - 1));
        addLine(`detached: ${formatReferenceDraft(removed)}`, { dimColor: true });
        break;
      }
      case 'goal': {
        const selected = selectedTaskRef.current;
        if (!selected) {
          addLine('no selected task; use /resume <run-id> before goal controls', { color: 'yellow' });
          break;
        }
        const operation = rest[0]?.toLocaleLowerCase() ?? 'show';
        try {
          if (operation === 'show' || operation === 'list') {
            const goalId = rest[1];
            if (rest[2]) throw new Error('usage: /goal [show [goal-id]]');
            if (goalId) {
              addLines(formatTaskGoalDetailHuman(await api.taskGoal(selected.id, goalId)).trimEnd().split('\n'), {
                color: TUI_STAGE_COLORS.memory,
              });
            } else {
              addLines(formatTaskGoalsHuman(await api.taskGoals(selected.id)).trimEnd().split('\n'), {
                color: TUI_STAGE_COLORS.memory,
              });
            }
            break;
          }
          if (operation === 'set') {
            const policy = ['required', 'optional'].includes(rest[1] ?? '') ? rest[1]! : 'optional';
            const bodyStart = policy === rest[1] ? 2 : 1;
            const criteriaIndex = rest.indexOf('--criteria', bodyStart);
            const objective = rest.slice(bodyStart, criteriaIndex < 0 ? undefined : criteriaIndex).join(' ').trim();
            const criteria = criteriaIndex < 0
              ? []
              : rest.slice(criteriaIndex + 1).join(' ').split('|').map((item) => item.trim()).filter(Boolean);
            if (!objective || (criteriaIndex >= 0 && criteria.length === 0)) {
              throw new Error('usage: /goal set [required|optional] <objective> [--criteria criterion one | criterion two]');
            }
            const before = await api.taskGoals(selected.id);
            const goalId = randomUUID();
            const command = await commands.forTask(selected.id, {
              type: 'goal.set', goalId, objective, budget: {},
              verification: { required: policy === 'required', criteria },
            }, undefined, before.taskRevision);
            const goal = validateTaskGoalRecord(command.result.result, selected.id, goalId);
            addLine(
              `created ${goal.state} goal ${goal.goalId} · verification ${policy}:${goal.verification.status}`
                + ` · command ${command.envelope.commandId}`,
              { color: TUI_STAGE_COLORS.memory, bold: true },
            );
            addLine('goal driving is host-bound; automatic goal driving is unsupported', {
              color: TUI_STAGE_COLORS.memory, dimColor: true,
            });
            break;
          }
          const stateByOperation: Record<string, TaskGoalState | undefined> = {
            pause: 'paused', resume: 'active', block: 'blocked', complete: 'complete', cancel: 'cancelled',
          };
          if (stateByOperation[operation]) {
            const goalId = rest[1];
            const reason = rest.slice(2).join(' ').trim();
            if (!goalId) throw new Error(`usage: /goal ${operation} <goal-id> [reason]`);
            const before = await api.taskGoals(selected.id);
            const command = await commands.forTask(selected.id, {
              type: 'goal.update', goalId, state: stateByOperation[operation],
              ...(reason ? { reason } : {}),
            }, undefined, before.taskRevision);
            const goal = validateTaskGoalDetail(command.result.result, selected.id, goalId);
            addLine(
              `goal ${goal.goalId} is ${goal.state} · command ${command.envelope.commandId}`,
              { color: goal.state === 'complete' ? TUI_STAGE_COLORS.output : TUI_STAGE_COLORS.memory, bold: true },
            );
            addLine('operator queue remains available; automatic goal driving is unsupported', {
              dimColor: true, color: TUI_STAGE_COLORS.memory,
            });
            break;
          }
          if (operation === 'evidence') {
            const [goalId, kindSpec, outcome, ...summaryParts] = rest.slice(1);
            const summary = summaryParts.join(' ').trim();
            if (
              !goalId || !kindSpec || !summary
              || !['supports', 'contradicts', 'neutral'].includes(outcome ?? '')
            ) {
              throw new Error('usage: /goal evidence <goal-id> <event:positive-seq|artifact:id|test|operator-note> <supports|contradicts|neutral> <summary>');
            }
            const evidenceSpec = parseTuiGoalEvidenceSpec(kindSpec);
            const before = await api.taskGoals(selected.id);
            const evidence: GoalEvidenceInput = {
              evidenceId: randomUUID(),
              kind: evidenceSpec.kind,
              outcome: outcome as GoalEvidenceInput['outcome'],
              summary,
              ...(evidenceSpec.eventSeq !== undefined ? { eventSeq: evidenceSpec.eventSeq } : {}),
              ...(evidenceSpec.artifactId !== undefined ? { artifactId: evidenceSpec.artifactId } : {}),
            };
            const command = await commands.forTask(selected.id, {
              type: 'goal.update', goalId, evidence,
            }, undefined, before.taskRevision);
            validateTaskGoalDetail(command.result.result, selected.id, goalId);
            addLine(
              `recorded ${outcome} ${kindSpec} evidence ${evidence.evidenceId} · goal ${goalId}`
                + ` · command ${command.envelope.commandId}`,
              { color: TUI_STAGE_COLORS.memory, bold: true },
            );
            break;
          }
          if (operation === 'verify') {
            const [goalId, status, ...summaryParts] = rest.slice(1);
            if (!goalId || !['pending', 'verified', 'failed'].includes(status ?? '')) {
              throw new Error('usage: /goal verify <goal-id> <pending|verified|failed> [summary]');
            }
            const [before, detail] = await Promise.all([
              api.taskGoals(selected.id),
              api.taskGoal(selected.id, goalId),
            ]);
            const summary = summaryParts.join(' ').trim();
            const command = await commands.forTask(selected.id, {
              type: 'goal.update', goalId,
              verification: {
                status: status as TaskGoalVerificationStatus,
                evidenceIds: detail.evidence.map((item) => item.evidenceId),
                ...(summary ? { summary } : {}),
              },
            }, undefined, before.taskRevision);
            const goal = validateTaskGoalDetail(command.result.result, selected.id, goalId);
            addLine(
              `goal ${goalId} verification ${goal.verification.status} · ${goal.verification.evidenceIds.length} evidence record(s)`
                + ` · command ${command.envelope.commandId}`,
              { color: goal.verification.status === 'verified' ? TUI_STAGE_COLORS.review : TUI_STAGE_COLORS.memory, bold: true },
            );
            break;
          }
          if (operation === 'budget') {
            const goalId = rest[1];
            if (!goalId) throw new Error('usage: /goal budget <goal-id> [turns=N input=N output=N elapsed=N]');
            const limits: TaskGoalBudget = {};
            for (const binding of rest.slice(2)) {
              const match = /^(turns|input|output|elapsed)=(\d+)$/.exec(binding);
              if (!match) throw new Error(`invalid budget binding ${binding}; use turns=N input=N output=N elapsed=N`);
              const amount = Number(match[2]);
              if (!Number.isSafeInteger(amount) || amount < 1) throw new Error(`${match[1]} budget must be a positive safe integer`);
              if (match[1] === 'turns') limits.maxTurns = amount;
              else if (match[1] === 'input') limits.maxInputTokens = amount;
              else if (match[1] === 'output') limits.maxOutputTokens = amount;
              else limits.maxElapsedMs = amount;
            }
            const before = await api.taskGoals(selected.id);
            const command = await commands.forTask(selected.id, {
              type: 'goal.update', goalId, budget: { mode: 'replace', limits },
            }, undefined, before.taskRevision);
            validateTaskGoalDetail(command.result.result, selected.id, goalId);
            addLine(
              `replaced goal ${goalId} budget${rest.length === 2 ? ' (all limits removed)' : ''}`
                + ` · command ${command.envelope.commandId}`,
              { color: TUI_STAGE_COLORS.memory, bold: true },
            );
            break;
          }
          throw new Error('usage: /goal [show|set|pause|resume|block|complete|cancel|evidence|verify|budget] ...');
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'lineage': {
        const selected = selectedTaskRef.current;
        if (!selected || rest[0]) {
          addLine('usage: /lineage (requires a selected task)', { color: 'yellow' });
          break;
        }
        try {
          addLines(formatTaskLineageHuman(await api.taskLineage(selected.id)).trimEnd().split('\n'), {
            color: TUI_STAGE_COLORS.parallel,
          });
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'fork': {
        const selected = selectedTaskRef.current;
        const inheritance = rest[0] ?? 'none';
        if (!selected || rest[1] || !['none', 'active', 'all'].includes(inheritance)) {
          addLine('usage: /fork [none|active|all] (selected task; latest completed boundary only)', { color: 'yellow' });
          break;
        }
        try {
          const lineage = await api.taskLineage(selected.id);
          if (!lineage.capabilities.isolatedGitWorktree) throw new Error('isolated Git worktree fork unavailable');
          if (!lineage.eligibility.canFork || !lineage.eligibleBoundary) {
            throw new Error(`task cannot fork${lineage.eligibility.reason ? `: ${lineage.eligibility.reason}` : ''}`);
          }
          if (lineage.headSeq !== lineage.eligibleBoundary.headSeq) {
            throw new Error('fork boundary moved during preflight; inspect /lineage and retry');
          }
          const childTaskId = randomUUID();
          const command = await commands.forTask(selected.id, {
            type: 'task.fork', childTaskId,
            baseTurnId: lineage.eligibleBoundary.baseTurnId,
            expectedHeadSeq: lineage.headSeq,
            goalInheritance: inheritance as 'none' | 'active' | 'all',
            isolation: 'isolated_git_worktree',
          }, undefined, lineage.taskRevision);
          const result = validateTaskForkResult(command.result, childTaskId);
          addLine(
            `fork / conversation checkpoint · child task ${result.childTaskId} · turn ${result.baseTurnId}@${result.baseEventSeq}`,
            { color: TUI_STAGE_COLORS.parallel, bold: true },
          );
          addLine(
            `isolated Git worktree ${result.worktree.path} · goals ${result.goalInheritance} · parent unchanged · not rollback`,
            { color: TUI_STAGE_COLORS.parallel },
          );
          addLine(
            'excluded: queued prompts, active turn, provider sessions, pending approvals, unresolved effects, recovery state, background work',
            { color: TUI_STAGE_COLORS.parallel, dimColor: true },
          );
          const [child, taskProjects] = await Promise.all([api.run(result.childTaskId), api.projects(true)]);
          selectTask(selectedTaskFromRun(child, taskProjects));
          attachRunStream(result.childTaskId, 0, false);
          addLine('selected the child task; its composer scope starts separately from the parent', {
            color: TUI_STAGE_COLORS.profile,
          });
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'context': {
        const selected = selectedTaskRef.current;
        if (!selected || rest[1]) {
          addLine('usage: /context [revision-id] (requires a selected task)', { color: 'yellow' });
          break;
        }
        try {
          if (rest[0]) {
            addLines(
              formatTaskContextRevisionHuman(await api.taskContextRevision(selected.id, rest[0])).trimEnd().split('\n'),
              { color: TUI_STAGE_COLORS.reflection },
            );
          } else {
            addLines(formatTaskContextHuman(await api.taskContext(selected.id)).trimEnd().split('\n'), {
              color: TUI_STAGE_COLORS.reflection,
            });
          }
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'compact': {
        const selected = selectedTaskRef.current;
        const summary = rest.join(' ').trim();
        if (!selected || !summary) {
          addLine('usage: /compact <manual context summary> (selected task must be paused, empty, and quiescent)', { color: 'yellow' });
          break;
        }
        try {
          const context = await api.taskContext(selected.id);
          if (!context.capabilities.manualCompaction || context.capabilities.providerContextReduction !== 'fresh_session_replay') {
            throw new Error('manual fresh-session replay compaction is unsupported for this task');
          }
          if (!context.eligibility.canCompact) {
            throw new Error(`task cannot compact context${context.eligibility.reason ? `: ${context.eligibility.reason}` : ''}`);
          }
          const contextRevisionId = randomUUID();
          const command = await commands.forTask(selected.id, {
            type: 'context.compact', contextRevisionId,
            baseContextRevisionId: context.activeContextRevisionId,
            expectedHeadSeq: context.eligibility.headSeq,
            summary,
          }, undefined, context.taskRevision);
          const revision = validateTaskContextRevisionDetail(
            command.result.result, selected.id, contextRevisionId,
          );
          addLine(
            `context ${revision.contextRevisionId} activated · fresh-session replay · structural hashes verified`,
            { color: TUI_STAGE_COLORS.reflection, bold: true },
          );
          addLine('transcript retained · semantic status unverified · combined rewind unavailable', {
            color: TUI_STAGE_COLORS.reflection, dimColor: true,
          });
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'queue': {
        const selected = selectedTaskRef.current;
        if (!selected) {
          addLine('no selected task; use /resume <run-id> before queue controls', { color: 'yellow' });
          return false;
        }
        const operation = rest[0]?.toLocaleLowerCase();
        if (!operation || operation === 'list') {
          if (rest[1]) {
            addLine('usage: /queue list', { color: 'yellow' });
            return false;
          }
          try {
            const control = await refreshTaskControl(selected.id);
            addLines(formatTaskControlHuman(control).trimEnd().split('\n'), {
              color: TUI_STAGE_COLORS.input,
            });
          } catch (error) {
            addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
          }
          break;
        }
        if (operation === 'pause' || operation === 'resume') {
          if (rest[1]) {
            addLine(`usage: /queue ${operation}`, { color: 'yellow' });
            return false;
          }
          try {
            const before = await refreshTaskControl(selected.id);
            const command = await commands.forTask(
              selected.id,
              { type: operation === 'pause' ? 'queue.pause' : 'queue.resume' },
              undefined,
              before.taskRevision,
            );
            const control = await refreshTaskControl(selected.id);
            addLine(
              `queue ${control.queue.mode} · admission ${control.queue.admission}`
                + ` · command ${command.envelope.commandId}`,
              { color: control.queue.mode === 'paused' ? TUI_STAGE_COLORS.comparison : TUI_STAGE_COLORS.output },
            );
          } catch (error) {
            addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
          }
          break;
        }
        return continueSelectedTask(rest.join(' ').trim());
      }
      case 'unqueue': {
        const selected = selectedTaskRef.current;
        const spec = rest[0];
        if (!selected || !spec || rest[1]) {
          addLine('usage: /unqueue <queue-item-id|position>', { color: 'yellow' });
          break;
        }
        try {
          const control = await refreshTaskControl(selected.id);
          const numeric = Number(spec);
          const item = control.queue.items.find((candidate) => candidate.queueItemId === spec)
            ?? (Number.isSafeInteger(numeric)
              ? control.queue.items.find((candidate) => candidate.position === numeric)
                ?? control.queue.items.find((candidate) => candidate.ordinal === numeric)
              : undefined);
          if (!item) throw new Error(`no queue item matches ${spec}`);
          if (item.status !== 'queued') {
            throw new Error(`queue item ${item.queueItemId} is ${item.status}; only queued items can be cancelled`);
          }
          const command = await commands.forTask(selected.id, {
            type: 'prompt.cancel',
            queueItemId: item.queueItemId,
          }, undefined, control.taskRevision);
          addLine(`cancelled queue item ${item.queueItemId} · command ${command.envelope.commandId}`, {
            color: TUI_STAGE_COLORS.error,
          });
          await refreshTaskControl(selected.id);
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'interrupt': {
        const selected = selectedTaskRef.current;
        if (!selected || rest[1]) {
          addLine('usage: /interrupt [exact-current-turn-id]', { color: 'yellow' });
          break;
        }
        try {
          const control = await refreshTaskControl(selected.id);
          const active = control.activeTurn;
          if (!active) throw new Error(`task ${selected.id} has no active turn`);
          if (rest[0] && rest[0] !== active.turnId) {
            throw new Error(`turn ${rest[0]} is not the exact current turn ${active.turnId}`);
          }
          if (control.capabilities.interruptMode === 'unsupported') {
            throw new Error(`turn interruption is unsupported for node ${active.nodeId}`);
          }
          const command = await commands.forTask(selected.id, {
            type: 'turn.interrupt',
            turnId: active.turnId,
          }, undefined, control.taskRevision);
          addLine(`interrupt requested for exact turn ${active.turnId} · command ${command.envelope.commandId}`, {
            color: TUI_STAGE_COLORS.comparison,
            bold: true,
          });
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'steer': {
        const selected = selectedTaskRef.current;
        let request: ReturnType<typeof tuiSteerIntent> | undefined;
        const existingLock = composerDraftRef.current.lockedSteer;
        if (!selected) {
          addLine('no selected task; /steer never starts or queues a task', { color: 'yellow' });
          return false;
        }
        try {
          request = tuiSteerIntent(cmdline);
          if (existingLock && (
            existingLock.taskId !== selected.id
            || existingLock.turnId !== request.turnId
            || existingLock.nodeId !== request.nodeId
            || existingLock.prompt !== request.prompt
          )) {
            throw new Error(
              `steer draft is locked to command ${existingLock.commandId}; restore its exact task/turn/node/text to reconcile without another send`,
            );
          }
          let command: import('../taskCommands.js').ExecutedCommand;
          if (existingLock) {
            command = await commands.steerForTask(
              selected.id,
              request,
              existingLock.commandId,
            );
          } else {
            const control = await refreshTaskControl(selected.id);
            exactReadySteerTarget(control, request.turnId, request.nodeId);
            command = await commands.steerForTask(
              selected.id,
              request,
              undefined,
              control.taskRevision,
            );
          }
          const result = validateTaskTurnSteerResult(command.result, request);
          composerDraftRef.current = { ...composerDraftRef.current, lockedSteer: undefined };
          setLockedSteer(undefined);
          addLines(formatTaskTurnSteerHuman(command.result, result).trimEnd().split('\n'), {
            color: TUI_STAGE_COLORS.output,
          });
          void refreshTaskControl(selected.id).catch(() => undefined);
          return true;
        } catch (error) {
          if (error instanceof AmbiguousCommandError && request) {
            const exactLock: LockedSteerDraft = existingLock ?? {
              commandId: error.commandId,
              taskId: selected.id,
              turnId: request.turnId,
              nodeId: request.nodeId,
              prompt: request.prompt,
            };
            composerDraftRef.current = { ...composerDraftRef.current, lockedSteer: exactLock };
            setLockedSteer(exactLock);
            addLine(
              `steer ${exactLock.commandId} is locked · Enter performs GET-only receipt reconciliation; it will not resend or queue`,
              { color: TUI_STAGE_COLORS.comparison, bold: true },
            );
          } else if (error instanceof TaskCommandRejectedError && existingLock) {
            composerDraftRef.current = { ...composerDraftRef.current, lockedSteer: undefined };
            setLockedSteer(undefined);
            addLine('the locked steer settled as rejected; its text remains in the composer and nothing was queued', {
              color: TUI_STAGE_COLORS.error,
            });
          }
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
          return false;
        }
      }
      case 'automations': {
        const operation = rest[0]?.toLowerCase() ?? 'list';
        try {
          let title = 'Automations';
          let rendered: string;
          if (operation === 'list') {
            if (rest[1]) throw new Error('usage: /automations [list]');
            rendered = formatAutomationListHuman(await api.automations());
          } else if (operation === 'show') {
            const [automationId, revisionRaw, extra] = rest.slice(1);
            if (!automationId || extra) throw new Error('usage: /automations show <automation-id> [definition-revision]');
            title = `Automation ${automationId}`;
            if (revisionRaw) {
              const revision = Number(revisionRaw);
              if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('definition revision must be a positive integer');
              rendered = formatAutomationRevisionHuman(await api.automationRevision(automationId, revision));
            } else {
              rendered = formatAutomationRecordHuman(await api.automation(automationId));
            }
          } else if (operation === 'history') {
            const [automationId, extra] = rest.slice(1);
            if (!automationId || extra) throw new Error('usage: /automations history <automation-id>');
            title = `Occurrence history · ${automationId}`;
            rendered = formatAutomationOccurrencesHuman(await api.automationOccurrences(automationId));
          } else if (operation === 'occurrence') {
            const [occurrenceId, extra] = rest.slice(1);
            if (!occurrenceId || extra) throw new Error('usage: /automations occurrence <occurrence-id>');
            title = `Occurrence ${occurrenceId}`;
            rendered = formatAutomationOccurrenceHuman(await api.automationOccurrence(occurrenceId));
          } else if (operation === 'preview') {
            const spec = rest.slice(1).join(' ');
            const separator = spec.indexOf('|');
            if (separator < 1) throw new Error('usage: /automations preview <numeric-cron> | <IANA-timezone>');
            const expression = spec.slice(0, separator).trim();
            const timezone = spec.slice(separator + 1).trim();
            if (!expression || !timezone) throw new Error('preview requires both cron expression and timezone');
            title = `Schedule preview · ${timezone}`;
            rendered = formatAutomationSchedulePreviewHuman(await api.previewAutomationSchedule({
              schedule: {
                kind: 'cron', expression, timezone, dialect: 'numeric-vixie-5',
                dstPolicy: { gap: 'skip', overlap: 'first' },
              }, count: 8,
            }));
          } else if (operation === 'close') {
            if (rest[1]) throw new Error('usage: /automations close');
            setAutomationPanel(null);
            addLine('automation panel closed', { dimColor: true });
            break;
          } else {
            throw new Error('usage: /automations [list|show|history|occurrence|preview|close]');
          }
          const lines = rendered.trimEnd().split('\n');
          setAutomationPanel({ title, lines, kind: 'automations' });
          addLines(lines, { color: AUTOMATION_TUI_COLOR });
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'automation': {
        const operation = rest[0]?.toLowerCase();
        try {
          if (operation === 'create') {
            const [definitionFile, automationId = randomUUID(), extra] = rest.slice(1);
            if (!definitionFile || extra) throw new Error('usage: /automation create <definition-json-file> [automation-id]');
            const executed = await automationCommands.execute(automationId, {
              type: 'automation.create', definition: automationDefinitionFromFile(definitionFile),
            });
            addLine(`automation create ${executed.result.status} · ${automationId} · command ${executed.envelope.commandId}`, {
              color: AUTOMATION_TUI_COLOR, bold: true,
            });
          } else if (operation === 'update') {
            const [automationId, definitionFile, extra] = rest.slice(1);
            if (!automationId || !definitionFile || extra) throw new Error('usage: /automation update <automation-id> <definition-json-file>');
            const executed = await automationCommands.execute(automationId, {
              type: 'automation.update', definition: automationDefinitionFromFile(definitionFile),
            });
            addLine(`automation update ${executed.result.status} · ${automationId} · command ${executed.envelope.commandId}`, {
              color: AUTOMATION_TUI_COLOR, bold: true,
            });
          } else if (operation === 'pause' || operation === 'resume' || operation === 'delete') {
            const [automationId, extra] = rest.slice(1);
            if (!automationId || extra) throw new Error(`usage: /automation ${operation} <automation-id>`);
            const executed = await automationCommands.execute(automationId, {
              type: `automation.${operation}` as 'automation.pause' | 'automation.resume' | 'automation.delete',
            });
            addLine(`automation ${operation} ${executed.result.status} · ${automationId} · command ${executed.envelope.commandId}`, {
              color: AUTOMATION_TUI_COLOR, bold: true,
            });
          } else if (operation === 'run-now') {
            const [automationId, extra] = rest.slice(1);
            if (!automationId || extra) throw new Error('usage: /automation run-now <automation-id>');
            const executed = await automationCommands.execute(automationId, { type: 'automation.trigger' });
            const result = executed.result.result;
            addLine(
              `manual occurrence ${executed.result.status}`
                + `${result?.type === 'automation.triggered' ? ` · ${result.occurrenceId} · ${result.status}` : ''}`
                + ` · command ${executed.envelope.commandId}`,
              { color: AUTOMATION_TUI_COLOR, bold: true },
            );
            addLine('run-now creates one manual occurrence; saved cadence and next scheduled slot are unchanged', {
              color: AUTOMATION_TUI_COLOR, dimColor: true,
            });
          } else if (operation === 'cancel') {
            const [occurrenceId, extra] = rest.slice(1);
            if (!occurrenceId || extra) throw new Error('usage: /automation cancel <occurrence-id>');
            const occurrence = await api.automationOccurrence(occurrenceId);
            const executed = await automationCommands.execute(occurrence.automationId, {
              type: 'occurrence.cancel', occurrenceId,
            });
            addLine(`exact occurrence cancel ${executed.result.status} · ${occurrenceId} · command ${executed.envelope.commandId}`, {
              color: TUI_STAGE_COLORS.error, bold: true,
            });
          } else {
            throw new Error('usage: /automation create|update|pause|resume|run-now|delete|cancel ...');
          }
          addLine('local-host scheduler · server must run · approvals deny-only · writes unsupported · success is unverified execution completion', {
            color: AUTOMATION_TUI_COLOR, dimColor: true,
          });
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'inbox': {
        const operation = rest[0]?.toLowerCase() ?? 'list';
        try {
          if (operation === 'close') {
            if (rest[1]) throw new Error('usage: /inbox close');
            setAutomationPanel(null);
            addLine('automation inbox panel closed', { dimColor: true });
            break;
          }
          if (operation === 'read') {
            const [cursorRaw, extra] = rest.slice(1);
            const cursor = Number(cursorRaw);
            if (!cursorRaw || extra || !Number.isSafeInteger(cursor) || cursor < 0) {
              throw new Error('usage: /inbox read <through-cursor>');
            }
            const executed = await notificationCommands.execute(cursor);
            addLine(`inbox read through ${executed.result.throughCursor} · previous ${executed.result.previousCursor} · command ${executed.result.commandId}`, {
              color: AUTOMATION_TUI_COLOR, bold: true,
            });
          }
          if (!['list', 'unread', 'read'].includes(operation)) {
            throw new Error('usage: /inbox [list|unread|read <through-cursor>|close]');
          }
          const view = await api.automationNotifications({
            actor: notificationCommands.actor,
            ...(operation === 'unread' ? { unreadOnly: true } : {}),
          });
          const lines = formatAutomationNotificationsHuman(view).trimEnd().split('\n');
          setAutomationPanel({ title: operation === 'unread' ? 'Automation inbox · unread' : 'Automation inbox', lines, kind: 'inbox' });
          addLines(lines, { color: AUTOMATION_TUI_COLOR });
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'profiles': {
        try {
          const [operation, extra] = rest;
          if (extra || (operation && operation !== 'live')) {
            throw new Error('usage: /profiles [live]');
          }
          const selected = selectedTaskRef.current;
          if (selected && operation !== 'live') {
            const snapshot = await api.taskAgentProfiles(selected.id);
            addLines(formatTaskAgentProfilesHuman(snapshot).split('\n'), { color: AGENT_PROFILE_COLOR });
          } else {
            if (!project && !cwd) throw new Error('select /project or /cwd before inspecting the live Agent Profile library');
            const catalog = await api.agentProfileCatalog(project?.id);
            addLines(formatAgentProfileCatalogHuman(catalog).split('\n'), { color: AGENT_PROFILE_COLOR });
            addLine('view-only library; mount an exact revision on a model/review node in the graph workspace', {
              color: AGENT_PROFILE_COLOR, dimColor: true,
            });
          }
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'profile': {
        try {
          if (rest[0] !== 'show') throw new Error('usage: /profile show [--live] <profile-id> [revision-id]');
          const args = rest.slice(1);
          const live = args[0] === '--live';
          if (live) args.shift();
          const [profileId, revisionId, extra] = args;
          if (!profileId || extra || !/^agent_[0-9a-f]{64}$/.test(profileId)
            || (revisionId !== undefined && !/^apr_[0-9a-f]{64}$/.test(revisionId))) {
            throw new Error('usage: /profile show [--live] <profile-id> [revision-id]');
          }
          const selected = selectedTaskRef.current;
          if (selected && !live) {
            const snapshot = await api.taskAgentProfiles(selected.id);
            if (!snapshot.frozen) throw new Error('selected legacy task has no reconstructable Agent Profile snapshot');
            const revision = frozenTaskAgentProfileRevision(snapshot, profileId, revisionId);
            if (!revision) throw new Error(`Agent Profile ${profileId}${revisionId ? ` revision ${revisionId}` : ''} is absent from the selected task snapshot`);
            addLines(formatAgentProfileRevisionHuman(revision).split('\n'), { color: AGENT_PROFILE_COLOR });
            const nodes = snapshot.bindings.filter((item) => item.profile.profileId === profileId
              && item.profile.revisionId === revision.revisionId).map((item) => item.nodeId);
            addLine(`FROZEN task binding · node(s) ${nodes.join(', ') || 'none'} · no hot reload`, {
              color: AGENT_PROFILE_COLOR, dimColor: true,
            });
          } else if (revisionId) {
            const resource = await api.agentProfileRevision(profileId, revisionId, project?.id);
            addLines(formatAgentProfileRevisionHuman(resource.revision).split('\n'), { color: AGENT_PROFILE_COLOR });
            addLine(`live registry pointer installed ${resource.installed ? 'yes' : 'no'} · current ${resource.current ? 'yes' : 'no'}`, {
              color: AGENT_PROFILE_COLOR, dimColor: true,
            });
          } else {
            const detail = await api.agentProfileDetail(profileId, project?.id);
            const revision = detail.entry?.revision ?? detail.revisions[0];
            if (!revision) throw new Error('Agent Profile detail contains no immutable revision');
            addLines(formatAgentProfileRevisionHuman(revision).split('\n'), { color: AGENT_PROFILE_COLOR });
            addLine(`installed ${detail.installed ? 'yes' : 'no'} · immutable revisions ${detail.revisions.length} · future task admission only`, {
              color: AGENT_PROFILE_COLOR, dimColor: true,
            });
          }
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'hooks': {
        try {
          const selected = selectedTaskRef.current;
          if (!selected) throw new Error('select a task before inspecting hooks');
          const operation = rest[0]?.toLowerCase();
          if (!operation) {
            addLines(formatTaskHookViewHuman(await api.taskHooks(selected.id)).trimEnd().split('\n'), { color: HOOK_COLOR });
            break;
          }
          if (operation !== 'list') throw new Error('usage: /hooks [list [before:<seq>|after:<seq>] [limit]]');
          let beforeSeq: number | undefined;
          let afterSeq: number | undefined;
          let limit: number | undefined;
          for (const token of rest.slice(1)) {
            const cursor = /^(before|after):(\d+)$/.exec(token);
            if (cursor) {
              const parsed = Number(cursor[2]);
              if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('hook sequence cursor must be a positive integer');
              if (cursor[1] === 'before') beforeSeq = parsed;
              else afterSeq = parsed;
              continue;
            }
            if (limit !== undefined || !/^\d+$/.test(token)) throw new Error('usage: /hooks list [before:<seq>|after:<seq>] [limit]');
            limit = Number(token);
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('hook activation limit must be 1..100');
          }
          if (beforeSeq !== undefined && afterSeq !== undefined) throw new Error('before and after hook cursors are mutually exclusive');
          const list = await api.taskHookActivations(selected.id, { beforeSeq, afterSeq, limit });
          addLines(formatTaskHookActivationListHuman(list).trimEnd().split('\n'), { color: HOOK_COLOR });
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'hook': {
        try {
          const selected = selectedTaskRef.current;
          const [activationId, extra] = rest;
          if (!selected) throw new Error('select a task before inspecting a hook activation');
          if (!activationId || extra) throw new Error('usage: /hook <activation-id>');
          addLines(
            formatTaskHookActivationDetailHuman(await api.taskHookActivation(selected.id, activationId)).trimEnd().split('\n'),
            { color: HOOK_COLOR },
          );
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'plugins': {
        const operation = rest[0]?.toLowerCase();
        try {
          if (!operation || operation === 'list' || operation === 'status' || operation === 'live') {
            if (rest[1]) throw new Error('usage: /plugins [list|live]');
            if (selectedTaskRef.current && operation !== 'live') {
              const frozen = await api.taskPlugins(selectedTaskRef.current.id);
              addLines(formatTaskPluginCatalogHuman(frozen).trimEnd().split('\n'), { color: PLUGIN_COLOR });
            } else {
              const catalog = await loadLivePluginCatalog();
              addLines(formatPluginCatalogHuman(catalog).trimEnd().split('\n'), { color: PLUGIN_COLOR });
              addLine(
                `view ${pluginCatalogContextRef.current ?? 'unknown'} · staged next-task plugins ${pluginSelection?.mode ?? 'default none'}`
                  + `${pluginSelection?.mode === 'explicit' ? ` · ${pluginSelection.pluginIds.join(', ')}` : ''}`,
                { color: PLUGIN_COLOR, dimColor: true },
              );
            }
            break;
          }
          if (selectedTaskRef.current) throw new Error('plugin selection is next-task-only; use /new first');
          if (lockedPluginStartCommandId) {
            throw new Error(`plugin-bound draft is locked to uncertain task.start ${lockedPluginStartCommandId}; retry it before changing selection`);
          }
          if (operation === 'clear') {
            if (rest[1]) throw new Error('usage: /plugins clear');
            stagePluginSelection(undefined);
            addLine('cleared staged plugin choice · fresh task default is none', { color: PLUGIN_COLOR });
            break;
          }
          if (operation === 'enabled' || operation === 'none') {
            if (rest[1]) throw new Error(`usage: /plugins ${operation}`);
            const selection: PluginSelection = operation === 'none'
              ? { mode: 'none' }
              : pluginSelectionFromCatalog(await loadLivePluginCatalog(), 'enabled');
            stagePluginSelection(selection);
            addLine(
              operation === 'none'
                ? 'staged next-task plugin mode none · no catalog precondition'
                : `staged enabled plugins · exact live catalog ${selection.mode === 'enabled' ? selection.expectedCatalogDigest : 'invalid'}`,
              { color: PLUGIN_COLOR, bold: true },
            );
            addLine('selection applies only to a fresh task; hooks and control-reachable Agent Profiles bind there, with no hot reload', {
              color: PLUGIN_COLOR, dimColor: true,
            });
            break;
          }
          if (operation === 'select') {
            const pluginIds = rest.slice(1);
            if (pluginIds.length === 0) throw new Error('usage: /plugins select <stable-plugin-id> [stable-plugin-id ...]');
            const selection = pluginSelectionFromCatalog(await loadLivePluginCatalog(), 'explicit', pluginIds);
            if (selection.mode !== 'explicit') throw new Error('plugin selector returned a non-explicit mode');
            stagePluginSelection(selection);
            addLine(
              `staged ${selection.pluginIds.length} exact plugin revision candidate(s) · catalog ${selection.expectedCatalogDigest}`,
              { color: PLUGIN_COLOR, bold: true },
            );
            break;
          }
          throw new Error('usage: /plugins [list|live|enabled|none|select|clear]');
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'unplugin': {
        const [pluginId, extra] = rest;
        try {
          if (!pluginId || extra) throw new Error('usage: /unplugin <stable-plugin-id|all>');
          if (selectedTaskRef.current) throw new Error('plugin selection is next-task-only; use /new first');
          if (lockedPluginStartCommandId) throw new Error(`plugin-bound draft is locked to task.start ${lockedPluginStartCommandId}`);
          if (pluginId.toLowerCase() === 'all') {
            stagePluginSelection({ mode: 'none' });
            addLine('staged next-task plugin mode none', { color: PLUGIN_COLOR });
            break;
          }
          if (pluginSelection?.mode !== 'explicit') throw new Error('no explicit plugin selection is staged');
          const remaining = pluginSelection.pluginIds.filter((id) => id !== pluginId.toLowerCase());
          if (remaining.length === pluginSelection.pluginIds.length) throw new Error(`plugin ${pluginId} is not staged`);
          const selection: PluginSelection = remaining.length
            ? pluginSelectionFromCatalog(await loadLivePluginCatalog(), 'explicit', remaining)
            : { mode: 'none' };
          stagePluginSelection(selection);
          addLine(
            remaining.length ? `removed plugin ${pluginId} · ${remaining.length} remain` : 'removed final plugin · mode none',
            { color: PLUGIN_COLOR },
          );
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'plugin': {
        const operation = rest[0]?.toLowerCase();
        const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        try {
          if (operation === 'show') {
            const live = rest.includes('--live');
            const args = rest.slice(1).filter((item) => item !== '--live');
            const [pluginId, revisionId, extra] = args;
            if (!pluginId || extra || !uuidPattern.test(pluginId)) {
              throw new Error('usage: /plugin show [--live] <plugin-id> [revision-id]');
            }
            if (selectedTaskRef.current && !live && !revisionId) {
              const frozen = await api.taskPlugins(selectedTaskRef.current.id);
              if (!frozen.frozen) {
                addLines(formatTaskPluginCatalogHuman(frozen).trimEnd().split('\n'), { color: PLUGIN_COLOR });
                break;
              }
              const snapshot = frozen.revisions.find((item) => item.pluginId === pluginId.toLowerCase());
              if (!snapshot) throw new Error(`plugin ${pluginId} is absent from the selected task snapshot`);
              addLine(`FROZEN plugin detail · task ${frozen.taskId} · ${snapshot.pluginId}`, { color: PLUGIN_COLOR, bold: true });
              addLine(`revision ${snapshot.revisionId} · bundle ${snapshot.bundleSha256}`, { color: PLUGIN_COLOR });
              addLine(`component/materialization/trust digests ${snapshot.componentDigest} / ${snapshot.materializationDigest} / ${snapshot.trustDigest}`, { color: PLUGIN_COLOR, dimColor: true });
              for (const component of snapshot.components) {
                addLine(`  ${component.kind} ${component.componentId} · ${component.status}${component.reason ? `/${component.reason}` : ''}${component.extensionId ? ` · extension ${component.extensionId}` : ''}${component.mcpServerId ? ` · MCP ${component.mcpServerId}` : ''}`, { color: PLUGIN_COLOR });
              }
              addLine(`hook plan ${frozen.hooks.hookPlanDigest} · inspect /hooks and /profiles; Agent Profiles are separate exact graph bindings · no hot reload`, { color: PLUGIN_COLOR, dimColor: true });
              break;
            }
            const projectId = project?.id;
            if (revisionId) {
              const resource = await api.pluginRevision(pluginId.toLowerCase(), revisionId, projectId);
              addLines(formatPluginRevisionHuman(resource).trimEnd().split('\n'), { color: PLUGIN_COLOR });
            } else {
              const detail = await api.pluginDetail(pluginId.toLowerCase(), projectId);
              addLines(formatPluginDetailHuman(detail).trimEnd().split('\n'), { color: PLUGIN_COLOR });
            }
            break;
          }
          if (operation === 'inspect') {
            const [directory, scope, extra] = rest.slice(1);
            if (!directory || !scope || extra || !isAbsolute(directory) || !['user', 'project'].includes(scope)) {
              throw new Error('usage: /plugin inspect <absolute-directory> <user|project>');
            }
            if (scope === 'project' && !project) throw new Error('project inspection requires a selected next-task /project');
            const inspection = await api.inspectPlugin({
              source: { type: 'local_directory', path: directory },
              scope: scope as 'user' | 'project',
              ...(scope === 'project' ? { projectId: project!.id } : {}),
            });
            addLines(formatPluginInspectionHuman(inspection).trimEnd().split('\n'), { color: PLUGIN_COLOR });
            addLine(`install with /plugin install ${inspection.inspectionId} [plugin-id] [disabled]`, { color: PLUGIN_COLOR, bold: true });
            break;
          }
          if (operation === 'install') {
            const [inspectionId, requestedId, state, extra] = rest.slice(1);
            if (!inspectionId || extra || (requestedId && !uuidPattern.test(requestedId)) || (state && state !== 'disabled')) {
              throw new Error('usage: /plugin install <inspection-id> [plugin-id] [disabled]');
            }
            const inspection = await api.pluginInspection(inspectionId);
            if (!inspection.valid || inspection.status !== 'ready') throw new Error(`inspection is ${inspection.status}/${inspection.valid ? 'valid' : 'invalid'}`);
            if (inspection.scope === 'project' && inspection.projectId !== project?.id) throw new Error('inspection project differs from selected next-task project');
            const pluginId = requestedId?.toLowerCase() ?? randomUUID();
            const executed = await pluginCommands.execute({
              type: 'plugin.put', pluginId, inspectionId: inspection.inspectionId,
              expectedBundleSha256: inspection.bundleSha256, enabled: state !== 'disabled',
            }, { ...(inspection.projectId ? { projectId: inspection.projectId } : {}) });
            const entry = pluginResultEntry(executed);
            addLine(`installed ${entry.manifest.name} · ${entry.pluginId} · ${entry.enabled ? 'enabled for future tasks' : 'disabled'} · command ${executed.envelope.commandId}`, { color: PLUGIN_COLOR, bold: true });
            addLine('not admitted/session-configured; hooks and Agent Profiles still require exact fresh-task planning/binding; no hot reload', { color: PLUGIN_COLOR, dimColor: true });
            break;
          }
          if (operation === 'enable' || operation === 'disable' || operation === 'delete') {
            const [pluginId, extra] = rest.slice(1);
            if (!pluginId || extra || !uuidPattern.test(pluginId)) throw new Error(`usage: /plugin ${operation} <plugin-id>`);
            const intent = operation === 'delete'
              ? { type: 'plugin.delete' as const, pluginId: pluginId.toLowerCase() }
              : { type: 'plugin.set-enabled' as const, pluginId: pluginId.toLowerCase(), enabled: operation === 'enable' };
            const executed = await pluginCommands.execute(intent, { ...(project ? { projectId: project.id } : {}) });
            addLine(`${operation} applied · plugin ${pluginId} · command ${executed.envelope.commandId} · future tasks only`, { color: PLUGIN_COLOR });
            break;
          }
          if (operation === 'trust' || operation === 'untrust') {
            const [pluginId, revisionId, ...specs] = rest.slice(1);
            if (!pluginId || !revisionId || !uuidPattern.test(pluginId) || specs.length === 0) {
              throw new Error(`usage: /plugin ${operation} <plugin-id> <revision-id> <hook-id>:<definition-sha256> [...]`);
            }
            const hooks = specs.map((spec) => {
              const separator = spec.lastIndexOf(':');
              const hookId = separator > 0 ? spec.slice(0, separator) : '';
              const hookDefinitionDigest = separator > 0 ? spec.slice(separator + 1) : '';
              if (!/^hook_[0-9a-f]{64}$/.test(hookId) || !/^[0-9a-f]{64}$/.test(hookDefinitionDigest)) {
                throw new Error('hook trust requires exact lowercase hook-id:definition-sha256 coordinates');
              }
              return { hookId, hookDefinitionDigest };
            });
            const executed = await pluginCommands.execute({
              type: 'plugin.set-hook-trust', pluginId: pluginId.toLowerCase(), revisionId,
              trusted: operation === 'trust', hooks,
            }, { ...(project ? { projectId: project.id } : {}) });
            const entry = pluginResultEntry(executed);
            addLine(`${operation} recorded for ${hooks.length} exact definitions · state ${entry.hookTrust.state} · command ${executed.envelope.commandId}`, { color: PLUGIN_COLOR });
            addLine('review trust alone is not task planning or activation; trusted shell hooks are arbitrary local code', { color: PLUGIN_COLOR, dimColor: true });
            break;
          }
          throw new Error('usage: /plugin show|inspect|install|enable|disable|trust|untrust|delete ...');
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'mcp': {
        const operation = rest[0]?.toLocaleLowerCase();
        try {
          if (!operation || operation === 'list' || operation === 'status' || operation === 'live') {
            if (rest[1]) throw new Error('usage: /mcp [list|live]');
            const catalog = await loadApplicableMcpCatalog({ live: operation === 'live' });
            addLines(formatMcpCatalogHuman(catalog).trimEnd().split('\n'), { color: MCP_COLOR });
            addLine(
              selectedTaskRef.current && operation !== 'live'
                ? `view ${mcpCatalogContextRef.current ?? 'unknown'} · immutable task snapshot; /new before staging a different selection`
                : `view ${mcpCatalogContextRef.current ?? 'unknown'} · next-task selection: ${mcpSelection?.mode ?? 'server-default enabled (captured at admission)'}`
                  + `${mcpSelection?.serverIds?.length ? ` · ${mcpSelection.serverIds.join(', ')}` : ''}`
                  + `${mcpSelection?.expectedCatalogDigest ? ` · digest ${mcpSelection.expectedCatalogDigest}` : ''}`,
              { color: MCP_COLOR, dimColor: true },
            );
            break;
          }
          if (operation === 'show') {
            const live = rest.includes('--live');
            const ids = rest.slice(1).filter((item) => item !== '--live');
            if (ids.length !== 1) throw new Error('usage: /mcp show [--live] <stable-server-id>');
            const serverId = ids[0]!.toLowerCase();
            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(serverId)) {
              throw new Error('MCP server ID must be a UUID');
            }
            const selected = selectedTaskRef.current;
            const detail = selected && !live
              ? (() => {
                  const catalog = mcpCatalogRef.current?.taskId === selected.id
                    ? mcpCatalogRef.current
                    : undefined;
                  return { catalog };
                })()
              : undefined;
            if (detail) {
              const catalog = detail.catalog ?? await loadApplicableMcpCatalog();
              const entry = catalog.entries.find((item) => item.serverId === serverId);
              if (!entry) throw new Error(`MCP server ${serverId} is absent from task ${selected!.id}'s frozen snapshot`);
              addLines(formatMcpServerHuman({
                protocol: 'spaghedag.mcp-server', version: 1,
                catalogDigest: catalog.digest, server: entry,
              }).trimEnd().split('\n'), { color: MCP_COLOR });
            } else {
              const catalog = await loadApplicableMcpCatalog({ live: true });
              const resource = await api.mcpServer(serverId, catalog.projectId);
              if (resource.catalogDigest !== catalog.digest) {
                throw new Error('MCP catalog changed while opening detail; refresh /mcp live');
              }
              addLines(formatMcpServerHuman(resource).trimEnd().split('\n'), { color: MCP_COLOR });
            }
            break;
          }
          if (operation === 'clear') {
            if (rest[1]) throw new Error('usage: /mcp clear');
            if (selectedTaskRef.current) throw new Error('MCP selection is next-task-only; use /new first');
            stageMcpSelection(undefined);
            addLine('cleared staged MCP choice · server captures its default enabled snapshot at admission', {
              color: MCP_COLOR,
            });
            break;
          }
          if (operation === 'enabled' || operation === 'none') {
            if (rest[1]) throw new Error(`usage: /mcp ${operation}`);
            if (selectedTaskRef.current) throw new Error('MCP selection is next-task-only; use /new first');
            const selection: McpSelection = operation === 'none'
              ? { mode: 'none' }
              : mcpSelectionFromCatalog(
                  await loadApplicableMcpCatalog({ live: true }),
                  operation,
                );
            stageMcpSelection(selection);
            addLine(
              selection.expectedCatalogDigest
                ? `staged next-task MCP mode ${selection.mode} · exact catalog ${selection.expectedCatalogDigest}`
                : 'staged next-task MCP mode none · no catalog precondition required',
              { color: MCP_COLOR, bold: true },
            );
            addLine('selected-task continuations retain their immutable MCP snapshot', {
              color: MCP_COLOR, dimColor: true,
            });
            break;
          }
          if (operation === 'select') {
            const serverIds = rest.slice(1);
            if (serverIds.length === 0) {
              throw new Error('usage: /mcp select <stable-server-id> [stable-server-id ...]');
            }
            if (selectedTaskRef.current) throw new Error('MCP selection is next-task-only; use /new first');
            const baseCatalog = await loadApplicableMcpCatalog({ live: true });
            const selection = pluginSelection && pluginSelection.mode !== 'none'
              ? composedExplicitMcpSelection(
                  baseCatalog,
                  await loadLivePluginCatalog(),
                  pluginSelection,
                  serverIds,
                )
              : mcpSelectionFromCatalog(baseCatalog, 'explicit', serverIds);
            stageMcpSelection(selection);
            addLine(
              `staged ${selection.serverIds!.length} explicit next-task MCP server(s) · exact stable IDs`,
              { color: MCP_COLOR, bold: true },
            );
            addLine(`catalog ${selection.expectedCatalogDigest} · no credential values copied`, {
              color: MCP_COLOR, dimColor: true,
            });
            break;
          }
          throw new Error('usage: /mcp [list|live|show|enabled|none|select|clear]');
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'unmcp': {
        const [serverId, extra] = rest;
        if (!serverId || extra) {
          addLine('usage: /unmcp <stable-server-id|all>', { color: 'yellow' });
          break;
        }
        try {
          if (selectedTaskRef.current) throw new Error('MCP selection is next-task-only; use /new first');
          if (serverId.toLowerCase() === 'all') {
            const selection: McpSelection = { mode: 'none' };
            stageMcpSelection(selection);
            addLine('staged next-task MCP mode none · no catalog precondition required', {
              color: MCP_COLOR,
            });
            break;
          }
          const catalog = await loadApplicableMcpCatalog({ live: true });
          if (mcpSelection?.mode !== 'explicit') {
            throw new Error('no explicit MCP selection is staged; use /mcp select or /mcp none');
          }
          const remaining = (mcpSelection.serverIds ?? []).filter((id) => id !== serverId.toLowerCase());
          if (remaining.length === (mcpSelection.serverIds ?? []).length) {
            throw new Error(`MCP server ${serverId} is not in the staged explicit selection`);
          }
          const selection: McpSelection = remaining.length
            ? pluginSelection && pluginSelection.mode !== 'none'
              ? composedExplicitMcpSelection(
                  catalog,
                  await loadLivePluginCatalog(),
                  pluginSelection,
                  remaining,
                )
              : mcpSelectionFromCatalog(catalog, 'explicit', remaining)
            : { mode: 'none' };
          stageMcpSelection(selection);
          addLine(
            remaining.length
              ? `removed MCP ${serverId} · ${remaining.length} explicit selection(s) remain`
              : `removed MCP ${serverId} · next-task MCP mode is none`,
            { color: MCP_COLOR },
          );
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'stop':
        if (!running || !runId) {
          addLine('no active run', { dimColor: true });
          break;
        }
        try {
          const command = await commands.forTask(runId, { type: 'task.stop' });
          addLine(
            `stop requested for run ${runId} · command ${command.envelope.commandId}`,
            { color: 'yellow' },
          );
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      case 'recover': {
        const [recoveryRunId, extra] = rest;
        if (!recoveryRunId || extra) {
          addLine('usage: /recover <run-id>', { color: 'yellow' });
          break;
        }
        if (running) {
          addLine('a run is already active — /stop it first', { color: 'yellow' });
          break;
        }
        try {
          const prior = await api.run(recoveryRunId);
          const priorEvents = Array.isArray(prior.events)
            ? prior.events
            : Array.isArray(prior.transcript)
              ? prior.transcript
              : [];
          const command = await commands.forTask(recoveryRunId, { type: 'task.recover' });
          const result = recordOf(command.result.result);
          const frontier = recordOf(result.frontier);
          addLine(
            `recovering run ${recoveryRunId} · frontier ${String(frontier.nodeId ?? 'verified')}`
            + ` · command ${command.envelope.commandId}`,
            { color: 'yellow', bold: true },
          );
          const taskProjects = await api.projects(true);
          selectTask({ ...selectedTaskFromRun(prior, taskProjects), status: 'running' });
          attachRunStream(recoveryRunId, taskEventCursor(priorEvents), true);
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'approvals':
        if (approvals.length === 0) addLine('(no pending approvals)', { dimColor: true });
        for (const approval of approvals) {
          addLine(`  ${approval.requestId}  node ${approval.nodeId}`);
          approval.options.forEach((option, index) => {
            addLine(`    ${index + 1}) ${option.optionId.padEnd(28)} ${option.name} (${option.kind})`, {
              dimColor: true,
            });
          });
        }
        if (approvals.length > 0) {
          addLine('keys 1-9 with an empty composer resolve the oldest request; /approve <request-id> <option-id> reaches any', {
            dimColor: true,
          });
        }
        break;
      case 'skills':
      case 'commands': {
        try {
          const live = rest[0] === '--live';
          const query = (live ? rest.slice(1) : rest).join(' ').trim();
          const catalog = await loadApplicableExtensionCatalog({ live });
          const kind = cmd === 'skills' ? 'skill' : 'command';
          for (const line of formatTuiExtensionCatalog(catalog, kind, query)) {
            addLine(line.text, line);
          }
          if (!catalog.taskId) {
            addLine(
              'live source/resource detail: /extension <stable-id>; accepted tasks retain their own frozen snapshot',
              { color: EXTENSION_COLOR, dimColor: true },
            );
          }
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'skill': {
        const [selector, ...argumentParts] = rest;
        if (!selector) {
          addLine('usage: /skill <stable-id|unambiguous-name> [raw arguments]', { color: 'yellow' });
          break;
        }
        try {
          const catalog = await loadApplicableExtensionCatalog();
          const draft = stageExtension(
            catalog,
            'skill',
            selector,
            argumentParts.length ? argumentParts.join(' ') : undefined,
          );
          setExtensionDrafts((current) => {
            const existing = current.findIndex((item) => item.extensionId === draft.extensionId);
            if (existing < 0) return [...current, draft];
            return current.map((item, index) => index === existing ? draft : item);
          });
          addLine(
            `staged skill ${draft.name} · ${draft.extensionId} · ${draft.scope}/${draft.trust}/${draft.support}`
              + ` · catalog ${draft.catalogDigest.slice(0, 16)}…`
              + `${draft.argsRaw === undefined ? '' : ` · ${Buffer.byteLength(draft.argsRaw, 'utf8')} inert argument bytes`}`,
            { color: EXTENSION_COLOR, bold: true },
          );
          addLine('the client keeps raw arguments inert and never expands the skill template', {
            color: EXTENSION_COLOR,
            dimColor: true,
          });
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'extensions': {
        addLine(
          `staged extensions · ${extensionDrafts.length} · implicit ${implicitSkills}`
            + `${implicitSkillsTouched ? ' (will be sent)' : ' (not explicitly staged)'}`
            + ` · last catalog ${extensionCatalogContextRef.current ?? 'not loaded'}`,
          { color: EXTENSION_COLOR, bold: true },
        );
        if (extensionDrafts.length === 0) {
          addLine('(none; use /skill, /command, or /pick skill|command)', { dimColor: true });
        }
        extensionDrafts.forEach((draft, index) => {
          addLine(
            `${index + 1}. ${draft.kind}:${draft.name} · ${draft.extensionId}`
              + ` · ${draft.scope}/${draft.trust}/${draft.support}/${draft.valid ? 'valid' : 'INVALID'}`,
            { color: draft.valid && draft.support !== 'unsupported' ? EXTENSION_COLOR : 'yellow' },
          );
          addLine(
            `   catalog ${draft.catalogDigest.slice(0, 16)}…`
              + `${draft.argsRaw === undefined ? ' · no arguments' : ` · ${Buffer.byteLength(draft.argsRaw, 'utf8')} inert argument bytes`}`,
            { dimColor: true },
          );
        });
        break;
      }
      case 'unextension': {
        const [specifier, extra] = rest;
        if (!specifier || extra) {
          addLine('usage: /unextension <index|all>', { color: 'yellow' });
          break;
        }
        if (specifier.toLocaleLowerCase() === 'all') {
          const count = extensionDrafts.length;
          setExtensionDrafts([]);
          addLine(`removed ${count} staged extension${count === 1 ? '' : 's'}`, {
            color: EXTENSION_COLOR,
          });
          break;
        }
        const index = Number(specifier);
        if (!Number.isSafeInteger(index) || index < 1 || index > extensionDrafts.length) {
          addLine(`extension index must be between 1 and ${extensionDrafts.length || 1}`, {
            color: 'yellow',
          });
          break;
        }
        const removed = extensionDrafts[index - 1]!;
        setExtensionDrafts((current) => current.filter((_item, draftIndex) => draftIndex !== index - 1));
        addLine(`removed staged ${removed.kind} ${removed.name}`, { color: EXTENSION_COLOR });
        break;
      }
      case 'implicit-skills': {
        const [policy, extra] = rest;
        if (!policy || extra || !['allow', 'deny'].includes(policy)) {
          addLine('usage: /implicit-skills <allow|deny>', { color: 'yellow' });
          break;
        }
        setImplicitSkills(policy as 'allow' | 'deny');
        setImplicitSkillsTouched(true);
        addLine(
          `staged implicit skill policy ${policy} for subsequent turns · server maximum 2 per turn`,
          { color: EXTENSION_COLOR, bold: true },
        );
        addLine(
          'vendor-format skills remain implicit-off by default; policy allows server evaluation but never bypasses trust/support controls',
          { color: EXTENSION_COLOR, dimColor: true },
        );
        break;
      }
      case 'extension': {
        const [extensionId, extra] = rest;
        if (!extensionId || extra) {
          addLine('usage: /extension <stable-id>', { color: 'yellow' });
          break;
        }
        const selected = selectedTaskRef.current;
        try {
          // Refetch by design: source/resource bodies are never retained in an unbounded TUI cache.
          const detail = selected
            ? await api.taskExtensionDetail(selected.id, extensionId)
            : cwd
              ? await api.extensionDetail(extensionId, { cwd })
              : project
                ? await api.extensionDetail(extensionId, { projectId: project.id })
                : undefined;
          if (!detail) {
            throw new Error('no selected task or next workspace; use /resume, /project, or /cwd first');
          }
          if (
            detail.entry.id !== extensionId
            || (selected && detail.taskId !== selected.id)
            || (!selected && (detail.sourceDivergence !== 'live' || detail.frozen))
          ) {
            throw new Error('server returned mismatched extension detail');
          }
          for (const line of formatTuiExtensionDetail(detail)) addLine(line.text, line);
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'invocations': {
        const [requestedTaskId, extra] = rest;
        if (extra) {
          addLine('usage: /invocations [task-id]', { color: 'yellow' });
          break;
        }
        const taskId = requestedTaskId ?? selectedTaskRef.current?.id;
        if (!taskId) {
          addLine('no selected task; use /resume <run-id> or /invocations <task-id>', {
            color: 'yellow',
          });
          break;
        }
        try {
          const value = await api.taskExtensionInvocations(taskId);
          if (value.taskId !== taskId) throw new Error('server returned invocations for a different task');
          for (const line of formatTuiExtensionInvocations(value)) addLine(line.text, line);
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'instructions': {
        try {
          const parsed = parseTuiInstructionsArgs(rest);
          const taskId = parsed.taskId ?? selectedTaskRef.current?.id;
          if (!taskId) {
            addLine(
              'no selected task; use /resume <run-id> or provide /instructions <task-id>',
              { color: 'yellow' },
            );
            break;
          }
          const resolution = await api.taskInstructions(taskId);
          if (resolution.taskId !== taskId) {
            throw new Error('server returned a mismatched task instruction snapshot');
          }
          instructionTaskIdRef.current = taskId;
          for (const line of formatTuiInstructionSummary(resolution)) addLine(line.text, line);
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'instruction': {
        try {
          const { specifier } = parseTuiInstructionArgs(rest);
          const taskId = instructionTaskIdRef.current ?? selectedTaskRef.current?.id;
          if (!taskId) {
            addLine(
              'no instruction snapshot is in context; use /resume <run-id> or /instructions <task-id> first',
              { color: 'yellow' },
            );
            break;
          }
          // Refetch by design: the TUI never retains an unbounded source-content cache.
          const resolution = await api.taskInstructions(taskId);
          if (resolution.taskId !== taskId) {
            throw new Error('server returned a mismatched task instruction snapshot');
          }
          if (!resolution.frozen) {
            for (const line of formatTuiInstructionSummary(resolution)) addLine(line.text, line);
            break;
          }
          const { source, index } = resolveInstructionSourceSpecifier(resolution, specifier);
          for (const line of formatTuiInstructionSource(resolution, source, index)) {
            addLine(line.text, line);
          }
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'event': {
        const [spec, extra] = rest;
        if (!spec || extra) {
          addLine('usage: /event <seq|latest>', { color: 'yellow' });
          break;
        }
        const seq = spec.toLowerCase() === 'latest' ? lastSeqRef.current : Number(spec);
        if (!Number.isSafeInteger(seq) || seq < 1) {
          addLine(`invalid event sequence "${spec}"`, { color: 'yellow' });
          break;
        }
        let envelope = eventCacheRef.current.get(seq);
        if (!envelope) {
          const task = selectedTaskRef.current;
          if (!task) {
            addLine('no selected task; use /resume <run-id> before durable event lookup', {
              color: 'yellow',
            });
            break;
          }
          try {
            const fetched = validateTaskEventEnvelope(await api.taskEvent(task.id, seq));
            if (fetched.taskId !== task.id || fetched.seq !== seq) {
              throw new Error('server returned a mismatched task event envelope');
            }
            eventCacheRef.current.set(fetched);
            envelope = fetched;
            addLine(`event ${seq} loaded from durable task storage`, { dimColor: true });
          } catch (error) {
            const keys = eventCacheRef.current.keys();
            const available = keys.length ? `${Math.min(...keys)}–${Math.max(...keys)}` : 'none';
            addLine(
              `${error instanceof Error ? error.message : String(error)} (cached: ${available})`,
              { color: 'yellow' },
            );
            break;
          }
        }
        const color = presentTaskEvent(envelope).lines[0]?.color ?? TUI_STAGE_COLORS.muted;
        addLine(
          `┌─ event ${envelope.seq} · ${envelope.type} · turn ${envelope.turnId} · ${envelope.timestamp}`,
          { color, bold: true },
        );
        addLine(expandedEventText(envelope), { color, dimColor: true });
        addLine(`└─ ${envelope.eventId} · parent ${envelope.parentEventId ?? 'none'}`, {
          color,
          dimColor: true,
        });
        break;
      }
      case 'approve': {
        const [requestId, optionId] = rest;
        if (!requestId || !optionId) {
          addLine('usage: /approve <request-id> <option-id>', { color: 'yellow' });
          break;
        }
        try {
          await resolveApprovalOption(requestId, optionId);
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'reject': {
        const requestId = rest[0];
        if (!requestId) {
          addLine('usage: /reject <request-id>', { color: 'yellow' });
          break;
        }
        const approval = approvals.find((item) => item.requestId === requestId);
        const option = approval?.options.find((item) => item.kind.startsWith('reject'));
        try {
          if (!approval) throw new Error(`pending approval ${requestId} is not attached to this TUI`);
          const command = option
            ? await commands.forTask(approval.taskId, {
                type: 'approval.resolve',
                requestId,
                optionId: option.optionId,
              })
            : await commands.forTask(approval.taskId, {
                type: 'approval.cancel',
                requestId,
              });
          addLine(`approval ${requestId} rejected · command ${command.envelope.commandId}`, {
            color: 'green',
          });
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'continue': {
        const [continuedRunId, nodeId, ...promptParts] = rest;
        const continuedPrompt = promptParts.join(' ').trim();
        if (!continuedRunId || !nodeId || !continuedPrompt) {
          addLine('usage: /continue <run-id> <node-id> <prompt>', { color: 'yellow' });
          return false;
        }
        if (selectedTaskRef.current?.id !== continuedRunId) {
          addLine(
            `legacy /continue is task-scoped; use /resume ${continuedRunId} first, then submit a plain prompt or /queue <prompt>`,
            { color: 'yellow' },
          );
          return false;
        }
        if (running) {
          addLine('a run is already active — /stop it first', { color: 'yellow' });
          return false;
        }
        try {
          const prior = await api.run(continuedRunId);
          const priorEvents = Array.isArray(prior.events)
            ? prior.events
            : Array.isArray(prior.transcript)
              ? prior.transcript
              : [];
          const stagedExtensions = extensionDrafts;
          const hasExtensionControl = stagedExtensions.length > 0 || implicitSkillsTouched;
          const stableCommandId = referenceDrafts.length > 0 || hasExtensionControl
            ? randomUUID()
            : undefined;
          let extensions: ReturnType<typeof selectionFromStaged> | undefined;
          if (hasExtensionControl) {
            const catalog = await api.taskExtensions(continuedRunId);
            if (catalog.taskId !== continuedRunId) {
              throw new Error('server returned an extension catalog for a different task');
            }
            extensionCatalogRef.current = catalog;
            extensionCatalogContextRef.current = `task:${continuedRunId}`;
            extensions = selectionFromStaged(catalog, stagedExtensions, implicitSkills);
          }
          let references: TaskReference[] | undefined;
          if (referenceDrafts.length > 0) {
            let taskProject: ProjectRecord | undefined;
            if (typeof prior.projectId === 'string' && prior.projectId) {
              taskProject = (await api.projects(true)).find((item) => item.id === prior.projectId);
              if (!taskProject) throw new Error(`task project ${prior.projectId} is unavailable`);
            }
            const resolved = await resolveTaskReferences(api, referenceDrafts, {
              commandId: stableCommandId!,
              ...(taskProject ? { project: taskProject } : {}),
              ...(!taskProject && typeof prior.cwd === 'string' && prior.cwd
                ? { workspace: { root: prior.cwd, label: `task ${continuedRunId}` } }
                : {}),
              ...(taskProject
                ? { localBase: taskProject.root }
                : typeof prior.cwd === 'string' && prior.cwd
                  ? { localBase: prior.cwd }
                  : {}),
            });
            references = resolved.references;
            for (const upload of resolved.uploads) {
              addLine(`uploaded ${upload.name} · ${upload.size} bytes · ${upload.uploadId}`, {
                color: TUI_STAGE_COLORS.profile,
                dimColor: true,
              });
            }
          }
          const command = await commands.forTask(
            continuedRunId,
            {
              type: 'turn.continue',
              nodeId,
              prompt: continuedPrompt,
              ...(references?.length ? { references } : {}),
              ...(extensions ? { extensions } : {}),
            },
            stableCommandId,
          );
          if (referenceDrafts.length > 0) setReferenceDrafts([]);
          if (stagedExtensions.length > 0) setExtensionDrafts([]);
          addLine(
            `continuing run ${continuedRunId} · node ${nodeId} · command ${command.envelope.commandId}`,
            { color: 'cyan' },
          );
          const taskProjects = await api.projects(true);
          selectTask({ ...selectedTaskFromRun(prior, taskProjects), status: 'running' });
          attachRunStream(continuedRunId, taskEventCursor(priorEvents), true);
          return true;
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
          return false;
        }
      }
      case 'tasks':
      case 'runs':
      case 'sessions': {
        try {
          const taskList = parseTaskListArgs(rest);
          await showTasks(taskList.query, taskList.archived);
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'rename': {
        const [id, ...titleParts] = rest;
        const title = titleParts.join(' ').trim();
        if (!id || !title) {
          addLine('usage: /rename <run-id> <title>', { color: 'yellow' });
          break;
        }
        try {
          await mutateTask(id, { type: 'task.rename', title }, 'renamed');
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'pin':
      case 'unpin': {
        const [id, extra] = rest;
        if (!id || extra) {
          addLine(`usage: /${cmd} <run-id>`, { color: 'yellow' });
          break;
        }
        try {
          await mutateTask(
            id,
            { type: 'task.pin', pinned: cmd === 'pin' },
            cmd === 'pin' ? 'pinned' : 'unpinned',
          );
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'archive':
      case 'restore': {
        const [id, extra] = rest;
        if (!id || extra) {
          addLine(`usage: /${cmd} <run-id>`, { color: 'yellow' });
          break;
        }
        try {
          await mutateTask(
            id,
            { type: cmd === 'archive' ? 'task.archive' : 'task.restore' },
            cmd === 'archive' ? 'archived' : 'restored',
          );
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'command': {
        const [selector, ...argumentParts] = rest;
        if (!selector) {
          addLine(
            'usage: /command <stable-id|unambiguous-name> [raw arguments] · /command status <task-command-id>',
            { color: 'yellow' },
          );
          break;
        }
        if (selector.toLocaleLowerCase() === 'status') {
          const [commandId, extra] = argumentParts;
          if (!commandId || extra) {
            addLine('usage: /command status <task-command-id>', { color: 'yellow' });
            break;
          }
          try {
            addLine(formatCommandLookup(await commands.status(commandId)), { dimColor: true });
          } catch (err) {
            addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
          }
          break;
        }
        try {
          const catalog = await loadApplicableExtensionCatalog();
          const draft = stageExtension(
            catalog,
            'command',
            selector,
            argumentParts.length ? argumentParts.join(' ') : undefined,
          );
          setExtensionDrafts((current) => {
            const existing = current.findIndex((item) => item.extensionId === draft.extensionId);
            if (existing < 0) return [...current, draft];
            return current.map((item, index) => index === existing ? draft : item);
          });
          addLine(
            `staged saved command ${draft.name} · ${draft.extensionId} · ${draft.scope}/${draft.trust}/${draft.support}`
              + ` · catalog ${draft.catalogDigest.slice(0, 16)}…`
              + `${draft.argsRaw === undefined ? '' : ` · ${Buffer.byteLength(draft.argsRaw, 'utf8')} inert argument bytes`}`,
            { color: EXTENSION_COLOR, bold: true },
          );
          addLine('the client keeps raw arguments inert; expansion occurs once on the server', {
            color: EXTENSION_COLOR,
            dimColor: true,
          });
        } catch (error) {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        }
        break;
      }
      case 'export': {
        const force = rest.includes('--force');
        const args = rest.filter((part) => part !== '--force');
        const [id, file, extra] = args;
        if (!id || extra) {
          addLine('usage: /export <run-id> [file] [--force]', { color: 'yellow' });
          break;
        }
        try {
          const bundle = await api.exportRun(id);
          const target = writeTaskExport(file ?? defaultTaskExportPath(id), bundle, { force });
          addLine(`exported task ${id}: ${target}`, { color: 'green' });
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'resume': {
        if (!arg) {
          addLine('usage: /resume <run-id>', { color: 'yellow' });
          break;
        }
        try {
          const run = await api.run(arg);
          const taskProjects = await api.projects(true);
          const selected = selectedTaskFromRun(run, taskProjects);
          selectTask(selected);
          addLine(`── attaching to run ${arg} · ${String(run.status ?? 'unknown')} ──`, {
            color: 'cyan',
            bold: true,
          });
          attachRunStream(arg, 0, taskStatusIsActive(run.status));
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'projects': {
        try {
          const list = await refreshProjects();
          if (list.length === 0) {
            addLine('(no trusted projects)', { dimColor: true });
            break;
          }
          const activeId = loadProjectId();
          for (const item of list) {
            const marker = item.id === activeId ? '*' : ' ';
            addLine(`${marker} ${item.id.padEnd(42)} ${item.name}${item.branch ? ` · ${item.branch}` : ''}`, {
              color: item.id === activeId ? 'green' : undefined,
            });
            addLine(`    ${item.root}`, { dimColor: true });
          }
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'project': {
        const spec = (rest[0]?.toLowerCase() === 'use' ? rest.slice(1) : rest).join(' ').trim();
        if (!spec) {
          if (project) addLine(`next task project: ${project.name} (${project.id})\n${project.root}`);
          else addLine('usage: /project [use] <id-or-name> (see /projects)', { color: 'yellow' });
          break;
        }
        try {
          const list = projects ?? (await refreshProjects());
          const selected = resolveProjectSpec(list, spec);
          if (!selectedTaskRef.current) {
            switchComposerScope(composerScopeKey({ projectId: selected.id }));
          }
          saveProjectId(selected.id);
          setProject(selected);
          setProjectIssue(null);
          setCwd(undefined);
          extensionCatalogRef.current = null;
          extensionCatalogContextRef.current = null;
          mcpCatalogRef.current = null;
          mcpCatalogContextRef.current = null;
          addLine(`next task project: ${selected.name} (${selected.id})\nnext task root: ${selected.root}`
            + `${selectedTaskRef.current ? `\nselected task ${selectedTaskRef.current.id} remains bound to ${selectedTaskRef.current.cwd}` : ''}`, {
            color: 'green',
          });
        } catch (err) {
          addLine(err instanceof Error ? err.message : String(err), { color: 'red' });
        }
        break;
      }
      case 'cwd': {
        if (!arg) {
          addLine('usage: /cwd <path>', { color: 'yellow' });
          break;
        }
        try {
          const canonical = realpathSync(arg);
          if (!statSync(canonical).isDirectory()) throw new Error('path is not a directory');
          if (!selectedTaskRef.current) switchComposerScope(composerScopeKey({ cwd: canonical }));
          setCwd(canonical);
          extensionCatalogRef.current = null;
          extensionCatalogContextRef.current = null;
          mcpCatalogRef.current = null;
          mcpCatalogContextRef.current = null;
          addLine(`next task root: ${canonical} (explicit /cwd)`
            + `${selectedTaskRef.current ? `\nselected task ${selectedTaskRef.current.id} remains bound to ${selectedTaskRef.current.cwd}` : ''}`, {
            color: 'green',
          });
        } catch (error) {
          addLine(`invalid /cwd ${arg}: ${error instanceof Error ? error.message : String(error)}`, {
            color: 'red',
          });
        }
        break;
      }
      case 'providers':
        await refreshProviders();
        if (!serverDown) addLine('providers refreshed', { dimColor: true });
        break;
      default:
        addLine(`unknown command /${cmd} — /help for the list`, { color: 'yellow' });
    }
  };

  const dispatchPrompt = (
    action: () => Promise<boolean>,
    options: { restoreInput?: string; composedDraft?: string[] } = {},
  ) => {
    if (submissionRef.current) {
      addLine('a task submission is already being dispatched; draft preserved', { color: 'yellow' });
      if (options.restoreInput) setInput((current) => current || options.restoreInput!);
      return;
    }
    submissionRef.current = true;
    setSubmitting(true);
    void action().then((success) => {
      if (success) {
        if (options.composedDraft) {
          setComposeLines((current) => current === options.composedDraft ? null : current);
        }
      } else {
        if (options.restoreInput) setInput((current) => current || options.restoreInput!);
        if (options.composedDraft) {
          addLine('task dispatch failed · multiline draft and staged references were retained', {
            color: 'yellow',
          });
        }
      }
    }, (error: unknown) => {
      addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
      if (options.restoreInput) setInput((current) => current || options.restoreInput!);
      if (options.composedDraft) {
        addLine('task dispatch failed · multiline draft and staged references were retained', {
          color: 'yellow',
        });
      }
    }).finally(() => {
      submissionRef.current = false;
      setSubmitting(false);
    });
  };

  const onSubmit = (value: string) => {
    setInput('');
    composerDraftRef.current = { ...composerDraftRef.current, input: '' };
    if (composeLines !== null) {
      const directive = value.trim().toLocaleLowerCase();
      if (directive === '.cancel') {
        setComposeLines(null);
        addLine('multiline draft cancelled', { dimColor: true });
        return;
      }
      if (directive === '.undo') {
        setComposeLines((current) => current ? current.slice(0, -1) : current);
        return;
      }
      if (directive === '.editor') {
        openEditorDraft(composeLines.join('\n'));
        return;
      }
      if (directive === '.send') {
        const draft = composeLines;
        const prompt = draft.join('\n');
        if (!prompt.trim()) {
          addLine('multiline prompt is empty; add content or .cancel', { color: 'yellow' });
          return;
        }
        addLine(`❯ multiline prompt · ${draft.length} line${draft.length === 1 ? '' : 's'}`, {
          dimColor: true,
        });
        dispatchPrompt(() => continueSelectedTask(prompt), { composedDraft: draft });
        return;
      }
      setComposeLines((current) => [...(current ?? []), value]);
      return;
    }
    const leftTrimmed = value.trimStart();
    const exactSteerLine = /^\/steer(?:[\t ]|$)/i.test(leftTrimmed);
    const trimmed = exactSteerLine ? leftTrimmed : value.trim();
    if (!trimmed.trim()) return;
    addLine(`❯ ${trimmed}`, { dimColor: true });
    if (trimmed.startsWith('!&')) {
      const command = trimmed.slice(2).trim();
      if (!command) addLine('usage: !& <command>', { color: 'yellow' });
      else void startTerminal(true, command);
    } else if (trimmed.startsWith('!')) {
      const command = trimmed.slice(1).trim();
      if (!command) addLine('usage: !<command>', { color: 'yellow' });
      else void startTerminal(false, command);
    } else if (trimmed.startsWith('/')) {
      if (/^\/(?:run|new|continue|steer)(?:\s|$)/i.test(trimmed)) {
        dispatchPrompt(async () => (await doCommand(trimmed)) !== false, {
          restoreInput: trimmed,
        });
      } else {
        void doCommand(trimmed).catch((error: unknown) => {
          addLine(error instanceof Error ? error.message : String(error), { color: 'red' });
        });
      }
    }
    else dispatchPrompt(() => continueSelectedTask(trimmed), { restoreInput: trimmed });
  };

  const nextWorkspaceLabel = cwd
    ? `ad hoc ${cwd}`
    : project
      ? `${project.name} · ${project.root}`
      : projectIssue
        ? `BLOCKED · ${projectIssue}`
        : 'UNBOUND · /project or /cwd required';
  const selectedTaskLabel = selectedTask
    ? `${selectedTask.id.slice(0, 8)} · ${selectedTask.status ?? 'unknown'} · ${selectedTask.cwd}`
    : 'none · plain prompts start fresh';
  const foregroundTerminal = foregroundTerminalId
    ? terminalSessions[foregroundTerminalId]
    : undefined;
  const filteredPickerOptions = picker
    ? filterPickerOptions(picker.options, picker.query)
    : [];
  const pickerStart = picker
    ? Math.max(0, Math.min(picker.selected - 4, filteredPickerOptions.length - 9))
    : 0;
  const pickerOptions = filteredPickerOptions.slice(pickerStart, pickerStart + 9);

  return (
    <Box flexDirection="column">
      {/* header: provider status pills */}
      <Box>
        <Text bold color="magenta">
          SpagheDAG
        </Text>
        <Text> </Text>
        {serverDown ? (
          <Text color="red">{SERVER_DOWN_MSG}</Text>
        ) : providers === null ? (
          <Text dimColor>loading providers…</Text>
        ) : (
          providers.map((p) => (
            <Text key={p.id} color={p.configured ? 'green' : 'gray'} inverse={p.configured} dimColor={!p.configured}>
              {' '}
              {p.id}{' '}
            </Text>
          ))
        )}
      </Box>

      <Box>
        <Text color={selectedTask ? TUI_STAGE_COLORS.profile : 'gray'}>
          {`selected task · ${selectedTaskLabel}`}
        </Text>
      </Box>
      <Box>
        <Text color={cwd || project ? TUI_STAGE_COLORS.profile : 'red'}>
          {`next task · ${nextWorkspaceLabel}`}
        </Text>
      </Box>

      {selectedTask && taskControl ? (
        <Box flexDirection="column" borderStyle="single" borderColor={taskControl.queue.mode === 'paused' ? TUI_STAGE_COLORS.comparison : TUI_STAGE_COLORS.input} paddingX={1}>
          <Text color={taskControl.queue.mode === 'paused' ? TUI_STAGE_COLORS.comparison : TUI_STAGE_COLORS.input} bold>
            {`queue ${taskControl.queue.mode} · admission ${taskControl.queue.admission} · waiting ${taskControl.queue.queued}`}
          </Text>
          <Text dimColor>
            {taskControl.activeTurn
              ? `active turn ${taskControl.activeTurn.turnId} · ${taskControl.activeTurn.status}/${taskControl.activeTurn.dispatchState} · node ${taskControl.activeTurn.nodeId}`
              : 'active turn none'}
          </Text>
          <Text dimColor>
            {`steer ${taskControl.capabilities.steerMode} · ${taskControl.steerTargets.length} exact live target${taskControl.steerTargets.length === 1 ? '' : 's'}`}
          </Text>
          {taskControl.steerTargets.slice(0, 3).map((target) => (
            <Text key={target.dispatchId} color={target.availability === 'ready' ? TUI_STAGE_COLORS.output : TUI_STAGE_COLORS.comparison}>
              {`${safeSteerText(target.turnId)}/${safeSteerText(target.nodeId)} · ${safeSteerText(target.backend)} · ${target.mode}/${target.availability}`
                + `${target.reason ? ` · ${target.reason}` : ''}`}
            </Text>
          ))}
          <Text dimColor>
            {`goals ${taskControl.capabilities.goalMode}/auto-drive ${taskControl.capabilities.goalAutoDrive}`
              + ` · fork ${taskControl.capabilities.forkModes.length ? 'isolated-worktree' : 'unsupported'}`
              + ` · context ${taskControl.capabilities.contextCompaction} · combined rewind unavailable`
              + ` · hook resolution ${taskControl.capabilities.hookResolution}`}
          </Text>
          {taskControl.hookBlock ? (
            <Box flexDirection="column">
              <Text color={HOOK_COLOR} bold>
                {`HOOK BLOCK · ${safeHookInline(taskControl.hookBlock.event)} · ${safeHookInline(taskControl.hookBlock.activationId)}`}
              </Text>
              <Text color="red">
                {`${safeHookInline(taskControl.hookBlock.reason)} · no retry/waiver; /stop only`}
              </Text>
            </Box>
          ) : null}
          {taskControl.queue.items.filter((item) => item.status === 'queued').slice(0, 3).map((item) => (
            <Text key={item.queueItemId} color={TUI_STAGE_COLORS.input}>
              {`#${item.ordinal} · position ${item.position ?? '—'} · ${item.queueItemId.slice(0, 12)}… · ${item.prompt.replace(/\s+/g, ' ').slice(0, 90)}`}
            </Text>
          ))}
          {taskControl.queue.queued > 3 ? <Text dimColor>{`+${taskControl.queue.queued - 3} more · /queue list`}</Text> : null}
        </Box>
      ) : null}

      {extensionDrafts.length > 0 || implicitSkillsTouched ? (
        <Box flexWrap="wrap" gap={1}>
          <Text color={EXTENSION_COLOR} bold>next turn extensions</Text>
          {extensionDrafts.map((draft) => (
            <Text
              key={draft.extensionId}
              backgroundColor={EXTENSION_COLOR}
              color="black"
            >
              {` ${draft.kind}:${draft.name}${draft.argsRaw === undefined ? '' : ' +args'} · ${draft.support} `}
            </Text>
          ))}
          {implicitSkillsTouched ? (
            <Text backgroundColor={EXTENSION_COLOR} color="black">
              {` implicit:${implicitSkills} `}
            </Text>
          ) : null}
        </Box>
      ) : null}

      {mcpSelection ? (
        <Box flexWrap="wrap" gap={1}>
          <Text color={MCP_COLOR} bold>next task MCP</Text>
          <Text backgroundColor={MCP_COLOR} color="black">
            {` ${mcpSelection.mode}${mcpSelection.serverIds?.length ? `:${mcpSelection.serverIds.length}` : ''} `}
          </Text>
          <Text dimColor>
            {`catalog ${mcpSelection.expectedCatalogDigest ?? 'missing digest'}`}
          </Text>
        </Box>
      ) : null}

      {pluginSelection ? (
        <Box flexWrap="wrap" gap={1}>
          <Text color={PLUGIN_COLOR} bold>next task plugins</Text>
          <Text backgroundColor={PLUGIN_COLOR} color="black">
            {` ${pluginSelection.mode}${pluginSelection.mode === 'explicit' ? `:${pluginSelection.pluginIds.length}` : ''} `}
          </Text>
          <Text dimColor>
            {pluginSelection.mode === 'none'
              ? 'none · no catalog precondition'
              : `catalog ${pluginSelection.expectedCatalogDigest}`}
          </Text>
          {lockedPluginStartCommandId ? (
            <Text color="red" bold>{` LOCKED ${lockedPluginStartCommandId} · exact retry only `}</Text>
          ) : null}
        </Box>
      ) : null}

      {lockedSteer ? (
        <Box borderStyle="single" borderColor={TUI_STAGE_COLORS.comparison} flexDirection="column" paddingX={1}>
          <Text color={TUI_STAGE_COLORS.comparison} bold>
            {`STEER LOCKED · ${lockedSteer.commandId}`}
          </Text>
          <Text dimColor>
            {`${lockedSteer.turnId}/${safeSteerText(lockedSteer.nodeId)} · GET-only receipt reconciliation · never reposted or queued`}
          </Text>
        </Box>
      ) : null}

      {automationPanel ? (
        <Box
          borderStyle="round"
          borderColor={AUTOMATION_TUI_COLOR}
          flexDirection="column"
          paddingX={1}
        >
          <Text color={AUTOMATION_TUI_COLOR} bold>
            {automationPanel.title}
          </Text>
          <Text dimColor>
            {automationPanel.kind === 'inbox'
              ? 'local durable inbox · no external delivery · /inbox read <cursor> · /inbox close'
              : 'local-host schedules · server must run · /automations close'}
          </Text>
          {automationPanel.lines.slice(0, 12).map((line, index) => (
            <Text key={`${automationPanel.kind}-${index}`} color={AUTOMATION_TUI_COLOR}>{line || ' '}</Text>
          ))}
          {automationPanel.lines.length > 12 ? (
            <Text dimColor>{`+${automationPanel.lines.length - 12} more lines in console history`}</Text>
          ) : null}
        </Box>
      ) : null}

      {picker ? (
        <Box borderStyle="round" borderColor={TUI_STAGE_COLORS.routing} flexDirection="column" paddingX={1}>
          <Text color={TUI_STAGE_COLORS.routing} bold>
            {picker.title} · search: {picker.query || '—'}
          </Text>
          <Text dimColor>type to filter · Backspace edits · ↑/↓ select · Enter stages · Esc clears/closes</Text>
          {pickerOptions.length === 0 ? (
            <Text color="yellow">no choices match “{picker.query}”</Text>
          ) : null}
          {pickerOptions.map((option, visibleIndex) => {
            const index = pickerStart + visibleIndex;
            const selected = index === picker.selected;
            return (
              <Box key={option.id} flexDirection="column">
                <Text color={selected ? 'black' : undefined} backgroundColor={selected ? TUI_STAGE_COLORS.routing : undefined} bold={selected}>
                  {`${selected ? '›' : ' '} ${option.label}`}
                </Text>
                <Text dimColor>{`    ${option.detail}`}</Text>
              </Box>
            );
          })}
          {filteredPickerOptions.length > pickerOptions.length ? (
            <Text dimColor>{`${pickerStart + 1}–${pickerStart + pickerOptions.length} of ${filteredPickerOptions.length}`}</Text>
          ) : null}
        </Box>
      ) : null}

      {foregroundTerminal ? (
        <Box borderStyle="round" borderColor={TUI_STAGE_COLORS.provider} flexDirection="column" paddingX={1}>
          <Text color={TUI_STAGE_COLORS.provider} bold>
            {`server PTY · ${foregroundTerminal.label} · ${foregroundTerminal.status} · cursor ${foregroundTerminal.cursor}`}
          </Text>
          <Text dimColor>{`${foregroundTerminal.id} · ${foregroundTerminal.cwd} · virtual xterm screen · OSC isolated · colors normalized · Ctrl-C ETX · Ctrl-] detach`}</Text>
          <Text>{terminalViewport(foregroundTerminal.output, 18) || ' '}</Text>
        </Box>
      ) : null}

      {composeLines !== null ? (
        <Box borderStyle="round" borderColor={TUI_STAGE_COLORS.plan} flexDirection="column" paddingX={1}>
          <Text color={TUI_STAGE_COLORS.plan} bold>
            {`multiline prompt · ${composeLines.length} line${composeLines.length === 1 ? '' : 's'} · ${composeLines.join('\n').length} chars`}
          </Text>
          <Text>{composeLines.slice(-8).map((line, index) => `${Math.max(1, composeLines.length - 7) + index}│ ${line}`).join('\n') || '(empty draft)'}</Text>
          <Text dimColor>Enter adds line · .send · .undo · .editor · .cancel</Text>
        </Box>
      ) : null}

      {/* live streaming region */}
      {running || live ? (
        <Box borderStyle="round" borderColor={liveColor} flexDirection="column" paddingX={1}>
          <Text color={liveColor} dimColor>{liveNode ? `streaming node ${liveNode} · v1 seq ${lastSeq}` : `connecting · after seq ${lastSeq}`}</Text>
          <Text color={liveColor}>{live || ' '}</Text>
        </Box>
      ) : null}

      {approvals.length > 0 && approvals[0] ? (
        <Box borderStyle="round" borderColor={TUI_STAGE_COLORS.routing} flexDirection="column" paddingX={1}>
          <Text color={TUI_STAGE_COLORS.routing} bold>
            {`approval pending · ${approvals[0].requestId} · node ${approvals[0].nodeId}${approvals.length > 1 ? ` · +${approvals.length - 1} more` : ''}`}
          </Text>
          {approvals[0].options.slice(0, 9).map((option, index) => (
            <Text key={option.optionId} color={TUI_STAGE_COLORS.routing}>
              {`  ${index + 1}) ${option.name} (${option.kind})`}
            </Text>
          ))}
          <Text dimColor>
            {approvals[0].options.length > 0
              ? `press 1-${Math.min(9, approvals[0].options.length)} with an empty composer to resolve the oldest request · /approve <request-id> <option-id> for any other`
              : `no options advertised · /reject ${approvals[0].requestId}`}
          </Text>
        </Box>
      ) : null}

      {/* status bar */}
      <Box>
        <Text backgroundColor="blue" color="white">
          {` next: ${modeLabel(mode)} │ permission: ${permissionPolicy} │ MCP: ${selectedTask ? 'task-frozen' : mcpSelection?.mode ?? 'server-default'} │ plugins: ${selectedTask ? 'task-frozen' : pluginSelection?.mode ?? 'default-none'}${lockedPluginStartCommandId ? '/LOCKED' : ''} │ automation: ${automationPanel?.kind ?? 'closed'} │ refs: ${referenceDrafts.length} │ ext: ${extensionDrafts.length}${implicitSkillsTouched ? `+implicit:${implicitSkills}` : ''} │ PTYs: ${Object.keys(terminalSessions).length}${foregroundTerminalId ? ' FG' : ''} │ selected: ${selectedTask?.id.slice(0, 8) ?? 'none'} │ node: ${liveNode ?? '—'} │ v1 seq: ${lastSeq || '—'} │ queue: ${taskControl?.queue.mode ?? '—'}/${taskControl?.queue.queued ?? 0} │ steer: ${taskControl?.capabilities.steerMode ?? '—'}/${taskControl?.steerTargets.length ?? 0}${lockedSteer ? '/LOCKED' : ''} │ ${activeTurnIdRef.current ? `turn ${activeTurnIdRef.current}` : 'idle'} `}
        </Text>
      </Box>

      {/* input */}
      <Box borderStyle="round" borderColor={foregroundTerminalId ? TUI_STAGE_COLORS.provider : composeLines !== null ? TUI_STAGE_COLORS.plan : lockedSteer ? TUI_STAGE_COLORS.comparison : running ? 'yellow' : 'green'}>
        <Text color="green">❯ </Text>
        <TextInput
          value={input}
          onChange={(value) => {
            if (lockedPluginStartCommandId || lockedSteer) return;
            setInput(value);
          }}
          onSubmit={onSubmit}
          focus={!foregroundTerminalId && !picker && !submitting}
          placeholder={foregroundTerminalId
            ? 'PTY input is direct · Ctrl-] detaches'
            : picker
              ? 'picker active'
              : composeLines !== null
                ? 'next line or .send/.undo/.editor/.cancel'
                : lockedPluginStartCommandId
                  ? `plugin task.start ${lockedPluginStartCommandId} uncertain · Enter retries exact durable draft`
                : lockedSteer
                  ? `steer ${lockedSteer.commandId} uncertain · Enter reconciles by GET only`
                : submitting
                  ? 'dispatching task command · draft is retained until accepted'
                  : selectedTask
                  ? running
                    ? 'Enter durably queues for selected task · /queue list · /interrupt'
                    : 'Enter continues selected task through durable queue · /new starts fresh'
                  : 'prompt starts fresh · !command or /command… · Ctrl-P picker · Ctrl-E editor'}
        />
      </Box>
    </Box>
  );
}
