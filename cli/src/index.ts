#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { isAbsolute } from 'node:path';
import React from 'react';
import { render } from 'ink';
import { Api } from './api.js';
import { runAgentProfileCli } from './agentProfileCli.js';
import { formatTaskAgentProfilesHuman } from './agentProfiles.js';
import {
  AUTOMATION_OPTION_NAMES,
  runAutomationCli,
  runAutomationNotificationCli,
} from './automationCli.js';
import {
  configPath,
  DEFAULT_SERVER,
  loadProjectId,
  loadServerUrl,
  saveProjectId,
  saveServerUrl,
} from './config.js';
import { runHeadless } from './headless.js';
import { formatTaskInstructionsHuman } from './instructions.js';
import {
  formatExtensionCatalogHuman,
  formatExtensionDetailHuman,
  formatExtensionInvocationsHuman,
} from './extensions.js';
import {
  formatMcpCatalogHuman,
  formatMcpServerHuman,
  parseMcpReferenceBindings,
} from './mcp.js';
import {
  McpRegistryCommandClient,
  mcpResultServer,
} from './mcpCommands.js';
import {
  formatPluginCatalogHuman,
  formatPluginDetailHuman,
  formatPluginInspectionHuman,
  formatPluginRevisionHuman,
  formatTaskPluginCatalogHuman,
} from './plugins.js';
import {
  loadLocalPluginCommand,
  PluginRegistryCommandClient,
  pluginResultEntry,
} from './pluginCommands.js';
import {
  CLI_EXIT_CODE,
  CLI_EXIT_CODE_HELP,
  exitCodeForError,
} from './exitCodes.js';
import { resolveProjectSpec } from './projects.js';
import {
  formatCommandLookup,
  loadLocalCommand,
  TaskCommandClient,
  TaskCommandRejectedError,
} from './taskCommands.js';
import { defaultTaskExportPath, formatTaskLine, writeTaskExport } from './tasks.js';
import { formatTaskControlHuman } from './taskControl.js';
import {
  formatTaskHookActivationDetailHuman,
  formatTaskHookActivationListHuman,
  formatTaskHookViewHuman,
} from './hooks.js';
import {
  canonicalSteerTurnId,
  exactReadySteerTarget,
  formatTaskTurnSteerHuman,
  validateSteerNodeId,
  validateSteerPrompt,
  validateTaskTurnSteerResult,
} from './steer.js';
import {
  formatTaskContextHuman,
  formatTaskContextRevisionHuman,
  formatTaskGoalDetailHuman,
  formatTaskGoalsHuman,
  formatTaskLineageHuman,
  validateTaskContextRevisionDetail,
  validateTaskForkResult,
  validateTaskGoalDetail,
  validateTaskGoalRecord,
} from './taskLifecycle.js';
import type {
  GoalEvidenceInput,
  McpEnvironmentBinding,
  McpHeaderBinding,
  McpServerInput,
  RunInfo,
  TaskForkGoalInheritance,
  TaskGoalBudget,
  TaskGoalState,
  TaskGoalVerificationStatus,
} from './types.js';

const HELP = `spaghedag — adaptive multi-model coding-agent orchestrator

Usage:
  spaghedag                               interactive TUI
  spaghedag -p "<prompt>" [options]       headless single run
  command | spaghedag --prompt-stdin ...  read one explicit prompt from stdin
  spaghedag --resume <run-id>             attach to a durable run stream
  spaghedag --resume <run-id> -p "<text>" enqueue while idle, then wait for its exact turn
  spaghedag --resume <run-id> -p "<text>" --queue [--wait]
  spaghedag project list                  list trusted projects
  spaghedag project add <path> [name]     register and trust an absolute directory
  spaghedag project use <id-or-name>      persist the active project
  spaghedag mcp list [--project <project>] inspect visible user/project MCP registry entries
  spaghedag mcp show <server-id>          inspect one stable-ID MCP entry and its references
  spaghedag mcp add <name> [options]      register/update stdio, HTTP, or SSE configuration
  spaghedag mcp enable|disable <server-id> durably change one registry entry
  spaghedag mcp delete <server-id>        durably delete one registry entry
  spaghedag plugin list                   inspect the live plugin registry
  spaghedag plugin show <plugin-id> [revision] inspect an installed/deleted pointer or immutable revision
  spaghedag plugin inspect <directory>    capture a bounded local descriptor without installing
  spaghedag plugin install <inspection>   durably install one exact captured bundle
  spaghedag plugin enable|disable <id>    change future-task eligibility
  spaghedag plugin trust|untrust <id> <revision> review an exact hook-definition set
  spaghedag plugin delete <plugin-id>     delete the live pointer; immutable revisions remain
  spaghedag agent-profile list            inspect visible reusable in-turn agent profiles
  spaghedag agent-profile show <id> [revision] inspect current or immutable profile truth
  spaghedag agent-profile create          create from an exact native JSON definition
  spaghedag agent-profile update <id>     create a new immutable revision from JSON
  spaghedag agent-profile enable|disable <id> change future-task eligibility
  spaghedag agent-profile delete <id>     delete live pointer; frozen task snapshots remain
  spaghedag automation list               list durable local-host schedules
  spaghedag automation show <id> [revision] inspect a schedule or immutable definition revision
  spaghedag automation preview            preview authoritative timezone/DST occurrences
  spaghedag automation create <name>      create a one-shot or recurring automation
  spaghedag automation update <id> <name> replace its full immutable definition
  spaghedag automation pause|resume <id>  gate future occurrence materialization
  spaghedag automation run-now <id>       create one manual occurrence (cadence unchanged)
  spaghedag automation delete <id>        delete the live definition; history remains
  spaghedag automation history <id>       inspect durable occurrence history
  spaghedag automation occurrence <id>    inspect exact task/queue/turn provenance
  spaghedag automation wait <occurrence>  wait for only that exact occurrence
  spaghedag automation cancel <occurrence> cancel only that exact occurrence
  spaghedag notification list             inspect the local durable automation inbox
  spaghedag notification read <cursor>    durably advance this CLI actor's read cursor
  spaghedag task list [query]             list active tasks (optionally search)
  spaghedag task list [query] --archived  list archived tasks
  spaghedag task list [query] --all       list active and archived tasks
  spaghedag task rename <run> <title>     rename a task
  spaghedag task pin|unpin <run>          change a task's pinned state
  spaghedag task archive|restore <run>    change a task's archived state
  spaghedag task stop <run>               stop a running task
  spaghedag task recover <run>            resume a verified interrupted scheduler frontier
  spaghedag task queue <run> [prompt]     durably enqueue a selected-task prompt
  spaghedag task queue list <run>         inspect canonical queue/active-turn state
  spaghedag task queue cancel <run> <item> cancel one immutable queued prompt
  spaghedag task queue pause|resume <run> gate or resume prompt admission
  spaghedag task interrupt <run> <turn>   interrupt exactly one active turn
  spaghedag task steer <run> <turn> <node> <text> inject text into one exact live turn target
  spaghedag task goal show <run> [goal]   inspect durable goals or one goal with evidence
  spaghedag task goal set <run> <objective> [goal options]
  spaghedag task goal update <run> <goal> <state> [--reason <text>]
  spaghedag task goal evidence <run> <goal> <kind> <outcome> <summary>
  spaghedag task goal verify <run> <goal> <status> [summary]
  spaghedag task goal budget <run> <goal> [budget options]
  spaghedag task lineage <run>             inspect exact fork boundary and lineage
  spaghedag task fork <run> --at-turn <id> create an isolated child task (not rollback)
  spaghedag task context <run> [--revision <id>] inspect context revisions
  spaghedag task compact <run> <summary>   structurally verify + activate fresh replay (semantics unverified)
  spaghedag task instructions <run>       inspect its frozen instruction snapshot
  spaghedag task skills <run>             inspect its frozen Skill/command catalog
  spaghedag task extension <run> <id>     inspect one frozen extension bundle
  spaghedag task invocations <run>        inspect durable extension activations
  spaghedag task plugins <run>            inspect its frozen selected-plugin snapshot
  spaghedag task agent-profiles <run>     inspect exact graph-node profile bindings
  spaghedag task hooks <run>              inspect its frozen hook plan and coverage
  spaghedag task hooks list <run>         inspect bounded lifecycle activation evidence
  spaghedag task hooks detail <run> <id>  inspect one exact activation and run cohort
  spaghedag skills list [project]         inspect a live workspace Skill catalog
  spaghedag commands list [project]       inspect a live workspace command catalog
  spaghedag skills detail <id> [project]  inspect one live Skill source/resource bundle
  spaghedag commands detail <id> [project] inspect one live command source/resource bundle
  spaghedag task export <run> [file]      export a versioned complete JSON bundle
  spaghedag approval resolve <run> <request> <option>
  spaghedag approval cancel <run> <request>
  spaghedag command status <command-id>   inspect durable local/server receipt state
  spaghedag config set server <url>       persist server URL
  spaghedag config get server             show effective server URL

Task query/export options:
  --all                                   include active and archived tasks
  --archived                              list archived tasks only
  --project <id-or-name>                  filter task list by trusted project
  --force                                 allow task export to replace an existing file
  --json                                  task instructions: echo the complete frozen server shape

Mutation safety:
  --command-id <uuid>                     stable v1 command identity for explicit retry
  A repeated steer command ID only reconciles GET /api/commands/:id; it never sends again.

Automation definition options:
  --definition-file <json>                exact full Automation V1 definition (update replaces all)
  --automation-id <uuid>                  stable create identity (otherwise command-derived)
  --at <ISO-or-epoch-ms>                  one-shot schedule, strictly in the future
  --cron <numeric-vixie-5>                recurring five-field numeric cron expression
  --timezone <IANA-zone>                  required cron timezone; DST gap skips, overlap uses first
  --target-task <uuid> --node <id>        enqueue into one existing task at each occurrence
  --project <id-or-name>                  create a fresh task occurrence in this project
  --workspace <isolated_git_worktree|shared_read_only> fresh task (default shared read-only; isolation opt-in)
  --misfire <skip|fire_once|catch_up>      explicit missed-run materialization policy
  --grace-ms <n> · --max-catch-up <n>     bounded misfire grace/catch-up policy
  --overlap <skip|queue|coalesce_latest>  concurrency behavior (with both maximum options)
  --max-active <n> · --max-pending <n>    bounded active/pending occurrences
  --notify <status>                       local inbox status; repeatable, no external delivery
  --status <state>                        automation list filter
  --after-cursor <n> | --before-cursor <n> catch-up ASC / newest-or-backward DESC
  --limit <n>                             bounded page size
  --unread                                notification list: events after the actor read cursor
  --wait                                  run-now: wait for exact occurrence; timeout only detaches
  Automation V1 runs only while this local server is running. Approvals are denied;
  unattended writes and external notification delivery are unsupported. “Succeeded” means
  execution completed; correctness remains unverified unless explicit verification evidence says otherwise.

MCP registry options (configuration evidence only; no live-health claim):
  --scope <user|project>                  required scope for mcp add
  --project <id-or-name>                  project visibility/scope (project add requires it)
  --transport <stdio|http|sse>            required transport for mcp add
  --server-id <uuid>                      stable entry ID (otherwise command-derived)
  --stdio-command <absolute-path>         stdio executable; no shell or PATH lookup
  --arg <literal>                         persisted stdio argument; repeatable, never shell-expanded
  --env-ref <TARGET=HOST_ENV>             required stdio environment reference; repeatable
  --optional-env-ref <TARGET=HOST_ENV>    optional stdio environment reference; repeatable
  --url <http-or-https-url>               credential-free HTTP/SSE URL
  --header-ref <HEADER=HOST_ENV>          required remote-header environment reference; repeatable
  --optional-header-ref <HEADER=HOST_ENV> optional remote-header environment reference; repeatable
  --timeout-ms <1000..120000>             advisory hint only; ACP V1 does not enforce it
  --disabled                              add the entry disabled
  Credential inputs use host-environment references; credential-shaped literal args are rejected.

Goal/fork/context options:
  --goal-id <uuid>                        explicit goal ID (otherwise command-derived)
  --max-turns <n>                         replace/set maximum goal turns
  --max-input-tokens <n>                  replace/set maximum goal input tokens
  --max-output-tokens <n>                 replace/set maximum goal output tokens
  --max-elapsed-ms <n>                    replace/set maximum goal elapsed milliseconds
  --verification <required|optional>      verification policy for goal creation
  --criterion <text>                      goal verification criterion; repeatable
  --reason <text>                         goal transition or compaction reason
  --evidence-id <uuid>                    evidence ID; repeat for verification selection
  --event-seq <n> · --artifact-id <id>    evidence provenance
  --at-turn <uuid>                        exact latest completed fork boundary
  --workspace <git-worktree>              isolated workspace (the only supported mode)
  --goals <none|active|all>               fork goal inheritance (default: none)
  --child-task-id <uuid>                  explicit child ID (otherwise command-derived)
  --revision <uuid>                       inspect one exact context revision
  --context-revision-id <uuid>            explicit compacted revision ID
  --summary-source-event <n>              exact durable event source for copied summary

Prompt references (repeatable; new task or selected-task prompt):
  --file <path>                           attach one file inside the bound workspace
  --folder <path>                         attach a bounded folder manifest
  --upload <path>                         upload a workspace-relative or absolute file (10 MiB max)
  --image <path>                          upload PNG/JPEG/GIF/WebP/AVIF for native delivery
  --git-diff <path|.>                     attach a scoped or whole-workspace Git diff
  --git-diff-mode <working|staged|both>   Git diff selection (default: both)
  --task-ref <task-id>                    attach a bounded whole-task snapshot
  --event-ref <task-id>:<seq>             attach one exact durable task event

Skills and saved commands (new task or selected-task prompt):
  --skill <stable-id-or-name>             stage one explicit Skill; repeatable
  --command <stable-id-or-name>           stage one saved command; repeatable
  --skill-arg <selector>=<raw>            bind inert raw arguments to that --skill
  --command-arg <selector>=<raw>          bind inert raw arguments to that --command
  --implicit-skills <allow|deny>          permit or suppress host-controlled implicit Skills
  Selectors resolve against the server catalog before mutation. Ambiguous names fail;
  stable IDs and the exact catalog digest are persisted in the durable task command.
  Templates are never expanded by the CLI. Headless ordering is Skills, then commands.

MCP selection (new tasks only; resumed tasks retain their frozen snapshot):
  --mcp <enabled|none>                    select enabled registry entries or no MCP servers
  --mcp-server <stable-uuid>              explicit server selection; repeatable, conflicts with --mcp
  Enabled/explicit selections bind the exact live catalog digest before admission;
  none carries no catalog precondition. Omitting both uses the server admission-time default.

Plugin registry/task selection:
  --plugins <enabled|none>                select all enabled plugins or explicitly none
  --plugin <stable-uuid>                  explicit plugin selection; repeatable, conflicts with --plugins
  --plugin-id <stable-uuid>               installation identity (otherwise command-derived)
  plugin inspect requires --scope user|project; project scope requires --project.
  plugin trust|untrust requires repeatable --hook <hook-id>:<definition-sha256>.

Agent Profile registry:
  --definition-file <json>                exact native profile definition (create/update)
  --scope <user|project>                  required for create; project requires --project
  --disabled                              create disabled for future task admission
  Profiles mount only on control-reachable model/review graph nodes. They use the existing
  node session, not workspace isolation or child/background tasks. Requirements only narrow
  frozen Skill/MCP authority, and lane output is execution-complete but unverified.
  Installed, enabled, trusted, materialized, admitted, and session-configured are distinct states.
  Skill/command/MCP schemas are validated at install; admission reverifies their frozen digests.
  Exact trusted hooks may execute only from a fresh task-frozen plan; trust/planning is not activation.
  Hook evidence exposes hashes/counts, never raw prompt/tool/env/process output; task snapshots never hot reload.

Interactive TUI:
  plain prompt                            durably enqueue for the selected task (fresh if none)
  /new [prompt]                          clear task context or start a fresh task
  /run <prompt>                          explicitly start a fresh task (compatibility command)
  /resume <run-id>                       select a task, replay it, and retain its recorded root
  !<command>                              open a foreground server PTY and submit a command
  !& <command>                            open a detached server PTY (not a local OS job)
  /shell list|attach|output|kill          manage this CLI's known server PTY sessions
  /compose · /editor                     multiline draft / explicit $VISUAL or $EDITOR handoff
  /pick <kind> · Ctrl-P                  searchable project/task/workflow/model picker
  Ctrl-C                                 send PTY ETX, else interrupt the exact active turn, else exit
  Ctrl-]                                 detach the foreground PTY without closing it
  /workspace                             show selected-task and next-task roots separately
  PTYs use an isolated virtual xterm screen; OSC is not emitted and colors are normalized.
  While a task is selected, shell/editor/attachments use its immutable recorded root.
  /project and /cwd configure only the next fresh task; the launch directory is never guessed.

Headless options:
  -p, --prompt <text>                     new-run prompt or --resume durable enqueue
  --prompt-stdin                          read UTF-8 prompt from stdin (never inferred)
  --model <provider:model>                Direct single-model mode
  --effort <level>                        advertised reasoning level for --model
  --graph <id-or-name>                    saved graph or builtin template
  --resume <run-id>                       attach to or continue an existing run
  --queue                                 enqueue a resumed prompt; return its receipt by default
  --wait                                  with --queue, wait for that exact queue item's turn-end
  --node <node-id>                        ACP session node for --resume (newest by default)
  --project <id-or-name>                  trusted project for a new run
  --cwd <dir>                             working directory for the run
  --approval <allow|ask|deny|auto>        ACP permission policy (default: allow)
  --browser <off|headless|headed>          attach isolated Playwright MCP tools
  --mcp <enabled|none>                    task-frozen managed MCP selection
  --mcp-server <stable-uuid>              repeatable explicit managed MCP selection
  --plugins <enabled|none>                task-frozen plugin selection
  --plugin <stable-uuid>                  repeatable explicit plugin selection
  --output <human|jsonl|final>            streamed text, v1 envelopes, or final output only
  --lane-tags                             prefix human stdout text with [node-id] at lane switches
  --timeout <seconds>                     wall limit; owned enqueue gets exact cancel/interrupt cleanup
  --json                                  stream unchanged v1 task-event envelopes as JSONL
  --json-legacy                           legacy raw JSONL (mutually exclusive with --json)
  -h, --help                              this help
  -v, --version                           version

Prompt/output rules:
  -p and --prompt-stdin are mutually exclusive. Plain --resume never reads stdin.
  --json is an alias for --output jsonl; aliases cannot be mixed with --output.
  New tasks require selected --project (including persisted) or explicit --cwd.
  Attach-only timeout leaves the observed task unchanged. SIGINT/SIGTERM use 130/143.
  Queue waits match queueItemId/turnId and finish only on that turn-end. A wait timeout detaches.

Unsupported in protocol v1 (rejected before dispatch):
  --output-schema · --token-budget

Exit codes:
${CLI_EXIT_CODE_HELP.map(([code, meaning]) => `  ${String(code).padEnd(3)} ${meaning}`).join('\n')}

Server URL resolution: SPAGHEDAG_SERVER > config > ${DEFAULT_SERVER}
Config file: ${configPath()}
`;

function fail(msg: string, code = CLI_EXIT_CODE.INVALID_INPUT): never {
  process.stderr.write(msg + '\n');
  process.exit(code);
}

function failError(error: unknown): never {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(error instanceof TaskCommandRejectedError ? error.exitCode : exitCodeForError(error));
}

function commandRunResult(result: unknown): RunInfo {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new Error('task command returned no task summary');
  }
  const run = result as RunInfo;
  if (typeof run.id !== 'string' || !run.id) throw new Error('task command returned no task id');
  return run;
}

function optionWasSupplied(value: unknown): boolean {
  return value !== undefined && value !== false && (!Array.isArray(value) || value.length > 0);
}

function hasUnexpectedOptions(values: Record<string, unknown>, allowed: string[]): boolean {
  const permitted = new Set([...allowed, 'help', 'version']);
  return Object.entries(values).some(([key, value]) => !permitted.has(key) && optionWasSupplied(value));
}

function positiveSafeInteger(value: unknown, option: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) fail(`--${option} must be a positive safe integer`);
  return parsed;
}

function goalBudgetFromOptions(values: Record<string, unknown>): TaskGoalBudget {
  const budget: TaskGoalBudget = {};
  const maxTurns = positiveSafeInteger(values['max-turns'], 'max-turns');
  const maxInputTokens = positiveSafeInteger(values['max-input-tokens'], 'max-input-tokens');
  const maxOutputTokens = positiveSafeInteger(values['max-output-tokens'], 'max-output-tokens');
  const maxElapsedMs = positiveSafeInteger(values['max-elapsed-ms'], 'max-elapsed-ms');
  if (maxTurns !== undefined) budget.maxTurns = maxTurns;
  if (maxInputTokens !== undefined) budget.maxInputTokens = maxInputTokens;
  if (maxOutputTokens !== undefined) budget.maxOutputTokens = maxOutputTokens;
  if (maxElapsedMs !== undefined) budget.maxElapsedMs = maxElapsedMs;
  return budget;
}

function derivedUuid(commandId: string, purpose: string): string {
  const hex = createHash('sha256').update(`spaghedag.cli.v1:${purpose}:${commandId}`).digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`;
}

function commandAndResourceId(
  values: Record<string, unknown>,
  resourceOption: string,
  purpose: string,
): { commandId: string; resourceId: string } {
  const commandId = String(values['command-id'] ?? randomUUID());
  return {
    commandId,
    resourceId: String(values[resourceOption] ?? derivedUuid(commandId, purpose)),
  };
}

async function main(): Promise<void> {
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        prompt: { type: 'string', short: 'p' },
        'prompt-stdin': { type: 'boolean', default: false },
        model: { type: 'string' },
        effort: { type: 'string' },
        graph: { type: 'string' },
        resume: { type: 'string' },
        queue: { type: 'boolean', default: false },
        wait: { type: 'boolean', default: false },
        node: { type: 'string' },
        project: { type: 'string' },
        cwd: { type: 'string' },
        approval: { type: 'string' },
        browser: { type: 'string' },
        mcp: { type: 'string' },
        'mcp-server': { type: 'string', multiple: true },
        plugins: { type: 'string' },
        plugin: { type: 'string', multiple: true },
        output: { type: 'string' },
        timeout: { type: 'string' },
        'output-schema': { type: 'string' },
        'token-budget': { type: 'string' },
        'max-turns': { type: 'string' },
        'max-input-tokens': { type: 'string' },
        'max-output-tokens': { type: 'string' },
        'max-elapsed-ms': { type: 'string' },
        verification: { type: 'string' },
        criterion: { type: 'string', multiple: true },
        reason: { type: 'string' },
        'goal-id': { type: 'string' },
        'evidence-id': { type: 'string', multiple: true },
        'event-seq': { type: 'string' },
        'artifact-id': { type: 'string' },
        'at-turn': { type: 'string' },
        workspace: { type: 'string' },
        goals: { type: 'string' },
        'child-task-id': { type: 'string' },
        revision: { type: 'string' },
        'context-revision-id': { type: 'string' },
        'summary-source-event': { type: 'string' },
        'command-id': { type: 'string' },
        'automation-id': { type: 'string' },
        'definition-file': { type: 'string' },
        at: { type: 'string' },
        cron: { type: 'string' },
        timezone: { type: 'string' },
        'target-task': { type: 'string' },
        misfire: { type: 'string' },
        'grace-ms': { type: 'string' },
        'max-catch-up': { type: 'string' },
        overlap: { type: 'string' },
        'max-active': { type: 'string' },
        'max-pending': { type: 'string' },
        notify: { type: 'string', multiple: true },
        status: { type: 'string' },
        after: { type: 'string' },
        'after-cursor': { type: 'string' },
        'before-cursor': { type: 'string' },
        'before-seq': { type: 'string' },
        'after-seq': { type: 'string' },
        limit: { type: 'string' },
        count: { type: 'string' },
        unread: { type: 'boolean', default: false },
        scope: { type: 'string' },
        transport: { type: 'string' },
        'server-id': { type: 'string' },
        'plugin-id': { type: 'string' },
        hook: { type: 'string', multiple: true },
        'stdio-command': { type: 'string' },
        arg: { type: 'string', multiple: true },
        'env-ref': { type: 'string', multiple: true },
        'optional-env-ref': { type: 'string', multiple: true },
        url: { type: 'string' },
        'header-ref': { type: 'string', multiple: true },
        'optional-header-ref': { type: 'string', multiple: true },
        'timeout-ms': { type: 'string' },
        disabled: { type: 'boolean', default: false },
        skill: { type: 'string', multiple: true },
        command: { type: 'string', multiple: true },
        'skill-arg': { type: 'string', multiple: true },
        'command-arg': { type: 'string', multiple: true },
        'implicit-skills': { type: 'string' },
        file: { type: 'string', multiple: true },
        folder: { type: 'string', multiple: true },
        upload: { type: 'string', multiple: true },
        image: { type: 'string', multiple: true },
        'git-diff': { type: 'string', multiple: true },
        'git-diff-mode': { type: 'string' },
        'task-ref': { type: 'string', multiple: true },
        'event-ref': { type: 'string', multiple: true },
        json: { type: 'boolean', default: false },
        'json-legacy': { type: 'boolean', default: false },
        'lane-tags': { type: 'boolean', default: false },
        all: { type: 'boolean', default: false },
        archived: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    }));
  } catch (err) {
    fail(`${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
  }

  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (values.version) {
    process.stdout.write('spaghedag 0.1.0\n');
    return;
  }
  if (values.json && values['json-legacy']) {
    fail('--json and --json-legacy are mutually exclusive');
  }
  if (values.prompt !== undefined && values['prompt-stdin']) {
    fail('-p/--prompt and --prompt-stdin are mutually exclusive');
  }
  if (values.effort !== undefined && values.model === undefined) {
    fail('--effort requires --model provider:model');
  }
  if (
    values['implicit-skills'] !== undefined
    && !['allow', 'deny'].includes(String(values['implicit-skills']))
  ) {
    fail('--implicit-skills must be allow or deny');
  }
  if (values['skill-arg'] && !values.skill) {
    fail('--skill-arg requires at least one --skill');
  }
  if (values['command-arg'] && !values.command) {
    fail('--command-arg requires at least one --command');
  }
  for (const option of ['output-schema', 'token-budget'] as const) {
    if (values[option] !== undefined) {
      fail(`--${option} is not supported by the server task protocol v1; no request was sent`);
    }
  }
  const lifecycleOptionNames = [
    'max-turns', 'max-input-tokens', 'max-output-tokens', 'max-elapsed-ms',
    'verification', 'criterion', 'reason', 'goal-id', 'evidence-id', 'event-seq',
    'artifact-id', 'at-turn', 'workspace', 'goals', 'child-task-id', 'revision',
    'context-revision-id', 'summary-source-event',
  ];
  const lifecycleCommand = positionals[0] === 'task'
    && ['goal', 'fork', 'context', 'compact'].includes(positionals[1] ?? '');
  const automationDefinitionCommand = positionals[0] === 'automation'
    && ['create', 'update'].includes(positionals[1] ?? '');
  const lifecycleOptionsUsedOutsideAutomation = lifecycleOptionNames
    .filter((name) => name !== 'workspace')
    .some((name) => optionWasSupplied(values[name]));
  if (!lifecycleCommand && (lifecycleOptionsUsedOutsideAutomation
    || (optionWasSupplied(values.workspace) && !automationDefinitionCommand))) {
    fail('goal/fork/context options require a matching "spaghedag task goal|fork|context|compact" command');
  }
  const hasPromptSource = values.prompt !== undefined || values['prompt-stdin'] === true;
  const mcpRegistryAdd = positionals[0] === 'mcp' && positionals[1] === 'add';
  const pluginInspect = positionals[0] === 'plugin' && positionals[1] === 'inspect';
  const pluginInstall = positionals[0] === 'plugin' && positionals[1] === 'install';
  const pluginTrust = positionals[0] === 'plugin'
    && ['trust', 'untrust'].includes(positionals[1] ?? '');
  const agentProfileMutation = positionals[0] === 'agent-profile'
    && ['create', 'update'].includes(positionals[1] ?? '');
  const agentProfileCreate = positionals[0] === 'agent-profile' && positionals[1] === 'create';
  const mcpRegistryOptionNames = [
    'transport', 'server-id', 'stdio-command', 'arg', 'env-ref',
    'optional-env-ref', 'url', 'header-ref', 'optional-header-ref', 'timeout-ms',
  ];
  if (!mcpRegistryAdd && mcpRegistryOptionNames.some((name) => optionWasSupplied(values[name]))) {
    fail('MCP registry configuration options require "spaghedag mcp add"');
  }
  if (optionWasSupplied(values.scope) && !mcpRegistryAdd && !pluginInspect && !agentProfileCreate) {
    fail('--scope applies only to MCP add, plugin inspect, or Agent Profile create');
  }
  if (optionWasSupplied(values.disabled) && !mcpRegistryAdd && !pluginInstall && !agentProfileCreate) {
    fail('--disabled applies only to MCP add, plugin install, or Agent Profile create');
  }
  if (optionWasSupplied(values['plugin-id']) && !pluginInstall) {
    fail('--plugin-id requires "spaghedag plugin install"');
  }
  if (optionWasSupplied(values.hook) && !pluginTrust) {
    fail('--hook requires "spaghedag plugin trust|untrust"');
  }
  const hasTaskMcpFlags = optionWasSupplied(values.mcp) || optionWasSupplied(values['mcp-server']);
  if (values.mcp !== undefined && !['enabled', 'none'].includes(String(values.mcp))) {
    fail('--mcp must be enabled or none');
  }
  if (values.mcp !== undefined && optionWasSupplied(values['mcp-server'])) {
    fail('--mcp and --mcp-server are mutually exclusive; repeat --mcp-server for explicit stable IDs');
  }
  const requestedMcpServerIds = (values['mcp-server'] as string[] | undefined) ?? [];
  if (requestedMcpServerIds.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) {
    fail('--mcp-server requires canonical stable UUIDs');
  }
  if (new Set(requestedMcpServerIds.map((id) => id.toLowerCase())).size !== requestedMcpServerIds.length) {
    fail('--mcp-server stable IDs must not be duplicated');
  }
  if (hasTaskMcpFlags && (positionals.length > 0 || !hasPromptSource || values.resume !== undefined)) {
    fail('--mcp/--mcp-server apply only when starting a new prompted task; resumed tasks retain their frozen MCP snapshot');
  }
  const hasTaskPluginFlags = optionWasSupplied(values.plugins) || optionWasSupplied(values.plugin);
  if (values.plugins !== undefined && !['enabled', 'none'].includes(String(values.plugins))) {
    fail('--plugins must be enabled or none');
  }
  if (values.plugins !== undefined && optionWasSupplied(values.plugin)) {
    fail('--plugins and --plugin are mutually exclusive; repeat --plugin for explicit stable IDs');
  }
  const requestedPluginIds = (values.plugin as string[] | undefined) ?? [];
  if (requestedPluginIds.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) {
    fail('--plugin requires canonical stable UUIDs');
  }
  if (new Set(requestedPluginIds.map((id) => id.toLowerCase())).size !== requestedPluginIds.length) {
    fail('--plugin stable IDs must not be duplicated');
  }
  if (hasTaskPluginFlags && (positionals.length > 0 || !hasPromptSource || values.resume !== undefined)) {
    fail('--plugins/--plugin apply only to a fresh prompted task; resumed tasks retain their frozen plugin snapshot');
  }
  const hasReferenceFlags = Boolean(
    values.file
    || values.folder
    || values.upload
    || values.image
    || values['git-diff']
    || values['task-ref']
    || values['event-ref']
    || values['git-diff-mode'] !== undefined,
  );
  if (values['git-diff-mode'] !== undefined && !values['git-diff']) {
    fail('--git-diff-mode requires at least one --git-diff');
  }
  const taskQueueOperation = positionals[0] === 'task' && positionals[1] === 'queue';
  const taskQueueControl = taskQueueOperation
    && ['list', 'cancel', 'pause', 'resume'].includes(positionals[2] ?? '');
  const taskQueueEnqueue = taskQueueOperation && !taskQueueControl;
  if (hasReferenceFlags && (!automationDefinitionCommand
    && !taskQueueEnqueue && (positionals.length > 0 || !hasPromptSource))) {
    fail('reference flags require -p/--prompt or --prompt-stdin for a new task or prompted --resume continuation');
  }
  const hasExtensionFlags = Boolean(
    values.skill
    || values.command
    || values['skill-arg']
    || values['command-arg']
    || values['implicit-skills'] !== undefined,
  );
  if (hasExtensionFlags && (!taskQueueEnqueue && (positionals.length > 0 || !hasPromptSource))) {
    fail('Skill/command flags require -p/--prompt or --prompt-stdin for a new task or prompted --resume continuation');
  }

  const automationTopLevel = positionals[0] === 'automation';
  const notificationTopLevel = positionals[0] === 'notification';
  const taskHookList = positionals[0] === 'task' && positionals[1] === 'hooks' && positionals[2] === 'list';
  if (!automationTopLevel && !notificationTopLevel
    && AUTOMATION_OPTION_NAMES.some((name) => (
      !(taskHookList && name === 'limit')
      && !(agentProfileMutation && name === 'definition-file')
      && optionWasSupplied(values[name])
    ))) {
    fail('automation/notification options require a matching "spaghedag automation ..." or "spaghedag notification ..." command');
  }

  if (positionals[0] === 'config') {
    const [, sub, key, ...restArgs] = positionals;
    if (sub === 'set' && key === 'server' && restArgs.length === 1) {
      saveServerUrl(restArgs[0]!);
      process.stdout.write(`server saved: ${loadServerUrl()} (${configPath()})\n`);
    } else if (sub === 'get' && key === 'server') {
      process.stdout.write(loadServerUrl() + '\n');
    } else {
      fail('usage: spaghedag config set server <url> | spaghedag config get server');
    }
    return;
  }

  const server = loadServerUrl();

  if (positionals[0] === 'agent-profile') {
    const api = new Api(server);
    try {
      process.exitCode = await runAgentProfileCli({ api, args: positionals.slice(1), values });
    } catch (error) {
      failError(error);
    }
    return;
  }

  if (positionals[0] === 'automation' || positionals[0] === 'notification') {
    if (values['prompt-stdin']) {
      fail('--prompt-stdin is not supported for automation definitions; use -p or --definition-file');
    }
    const api = new Api(server);
    try {
      process.exitCode = positionals[0] === 'automation'
        ? await runAutomationCli({ api, server, args: positionals.slice(1), values })
        : await runAutomationNotificationCli({ api, server, args: positionals.slice(1), values });
    } catch (error) {
      failError(error);
    }
    return;
  }

  if (positionals[0] === 'plugin') {
    const [, sub, ...args] = positionals;
    const api = new Api(server);
    const projectContext = async (): Promise<string | undefined> => {
      const spec = values.project as string | undefined;
      return spec ? resolveProjectSpec(await api.projects(), spec).id : undefined;
    };
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    try {
      if (sub === 'list') {
        const [extra] = args;
        if (extra || hasUnexpectedOptions(values, ['project', 'json'])) {
          fail('usage: spaghedag plugin list [--project <id-or-name>] [--json]');
        }
        const catalog = await api.pluginCatalog(await projectContext());
        if (values.json) process.stdout.write(`${JSON.stringify(catalog)}\n`);
        else process.stdout.write(formatPluginCatalogHuman(catalog));
      } else if (sub === 'show') {
        const [pluginId, revisionId, extra] = args;
        if (!pluginId || extra || hasUnexpectedOptions(values, ['project', 'json'])) {
          fail('usage: spaghedag plugin show <plugin-id> [revision-id] [--project <id-or-name>] [--json]');
        }
        if (!uuidPattern.test(pluginId)) fail('plugin ID must be a UUID');
        const projectId = await projectContext();
        if (revisionId) {
          const resource = await api.pluginRevision(pluginId.toLowerCase(), revisionId, projectId);
          if (resource.revision.pluginId !== pluginId.toLowerCase() || resource.revision.revisionId !== revisionId) {
            throw new Error('server returned a different immutable plugin revision');
          }
          if (values.json) process.stdout.write(`${JSON.stringify(resource)}\n`);
          else process.stdout.write(formatPluginRevisionHuman(resource));
        } else {
          const detail = await api.pluginDetail(pluginId.toLowerCase(), projectId);
          if (detail.entry && detail.entry.pluginId !== pluginId.toLowerCase()) {
            throw new Error('server returned a different plugin ID');
          }
          if (values.json) process.stdout.write(`${JSON.stringify(detail)}\n`);
          else process.stdout.write(formatPluginDetailHuman(detail));
        }
      } else if (sub === 'inspect') {
        const [directory, extra] = args;
        if (!directory || extra || hasUnexpectedOptions(values, ['scope', 'project', 'json'])) {
          fail('usage: spaghedag plugin inspect <absolute-directory> --scope <user|project> [--project <id-or-name>] [--json]');
        }
        if (!isAbsolute(directory)) fail('plugin inspection directory must be absolute');
        const scope = String(values.scope ?? '');
        if (scope !== 'user' && scope !== 'project') fail('--scope must be user or project');
        let projectId: string | undefined;
        if (scope === 'project') {
          if (!values.project) fail('project-scoped plugin inspection requires --project <id-or-name>');
          projectId = await projectContext();
        } else if (values.project !== undefined) {
          fail('user-scoped plugin inspection forbids --project');
        }
        const inspection = await api.inspectPlugin({
          source: { type: 'local_directory', path: directory },
          scope,
          ...(projectId ? { projectId } : {}),
        });
        if (values.json) process.stdout.write(`${JSON.stringify(inspection)}\n`);
        else process.stdout.write(formatPluginInspectionHuman(inspection));
      } else if (sub === 'install') {
        const [inspectionId, extra] = args;
        if (
          !inspectionId || extra || !uuidPattern.test(inspectionId)
          || hasUnexpectedOptions(values, ['project', 'json', 'command-id', 'plugin-id', 'disabled'])
        ) {
          fail('usage: spaghedag plugin install <inspection-id> [--plugin-id <uuid>] [--disabled] [--project <id-or-name>] [--command-id <uuid>] [--json]');
        }
        const commandId = String(values['command-id'] ?? randomUUID()).toLowerCase();
        if (!uuidPattern.test(commandId)) fail('--command-id must be a UUID');
        const requestedPluginId = values['plugin-id'] === undefined
          ? undefined
          : String(values['plugin-id']).toLowerCase();
        if (requestedPluginId && !uuidPattern.test(requestedPluginId)) fail('--plugin-id must be a UUID');
        const prior = loadLocalPluginCommand(commandId);
        let intent: Extract<import('./types.js').PluginRegistryCommandIntent, { type: 'plugin.put' }>;
        let projectId = await projectContext();
        if (prior) {
          if (prior.envelope.intent.type !== 'plugin.put') {
            throw new Error(`commandId ${commandId} is locked to a different plugin registry mutation`);
          }
          if (
            prior.envelope.intent.inspectionId !== inspectionId.toLowerCase()
            || (requestedPluginId && prior.envelope.intent.pluginId !== requestedPluginId)
            || prior.envelope.intent.enabled !== (values.disabled !== true)
          ) throw new Error(`commandId ${commandId} is locked to a different plugin installation`);
          intent = prior.envelope.intent;
        } else {
          const inspection = await api.pluginInspection(inspectionId.toLowerCase());
          if (!inspection.valid) throw new Error('plugin inspection is invalid; inspect its diagnostics before installation');
          if (inspection.status !== 'ready') {
            throw new Error(`plugin inspection is ${inspection.status}; create a fresh inspection before a new installation command`);
          }
          if (inspection.scope === 'project') {
            if (!projectId) fail('project-scoped plugin installation requires --project <id-or-name>');
            if (projectId !== inspection.projectId) fail('selected project does not match the immutable inspection scope');
          } else if (projectId) {
            fail('user-scoped plugin installation forbids --project');
          }
          intent = {
            type: 'plugin.put',
            pluginId: requestedPluginId ?? derivedUuid(commandId, 'plugin'),
            inspectionId: inspection.inspectionId,
            expectedBundleSha256: inspection.bundleSha256,
            enabled: values.disabled !== true,
          };
        }
        const executed = await new PluginRegistryCommandClient(api).execute(intent, {
          commandId,
          ...(projectId ? { projectId } : {}),
        });
        const entry = pluginResultEntry(executed);
        if (values.json) process.stdout.write(`${JSON.stringify(executed.result)}\n`);
        else process.stderr.write(
          `installed plugin ${entry.manifest.name} · ${entry.pluginId} · revision ${entry.revisionId}`
            + ` · ${entry.enabled ? 'enabled for future tasks' : 'disabled'}`
            + ` · hook trust ${entry.hookTrust.state} · registry ${executed.result.revisionAfter}`
            + ` · command ${executed.envelope.commandId}\n`
            + 'not task-admitted or session-configured; hooks and Agent Profiles require exact fresh-task planning/binding; no hot reload\n',
        );
      } else if (sub === 'enable' || sub === 'disable' || sub === 'delete') {
        const [pluginId, extra] = args;
        if (
          !pluginId || extra || !uuidPattern.test(pluginId)
          || hasUnexpectedOptions(values, ['project', 'json', 'command-id'])
        ) {
          fail(`usage: spaghedag plugin ${sub} <plugin-id> [--project <id-or-name>] [--command-id <uuid>] [--json]`);
        }
        const projectId = await projectContext();
        const intent = sub === 'delete'
          ? { type: 'plugin.delete' as const, pluginId: pluginId.toLowerCase() }
          : { type: 'plugin.set-enabled' as const, pluginId: pluginId.toLowerCase(), enabled: sub === 'enable' };
        const executed = await new PluginRegistryCommandClient(api).execute(intent, {
          commandId: values['command-id'] as string | undefined,
          ...(projectId ? { projectId } : {}),
        });
        if (values.json) process.stdout.write(`${JSON.stringify(executed.result)}\n`);
        else if (sub === 'delete') process.stderr.write(
          `deleted live plugin pointer ${executed.result.result?.deletedPluginId}`
            + ` · immutable revisions retained · registry ${executed.result.revisionAfter}`
            + ` · command ${executed.envelope.commandId}\n`,
        );
        else {
          const entry = pluginResultEntry(executed);
          process.stderr.write(
            `${entry.enabled ? 'enabled' : 'disabled'} plugin ${entry.manifest.name} · ${entry.pluginId}`
              + ` · affects future task eligibility only · registry ${executed.result.revisionAfter}`
              + ` · command ${executed.envelope.commandId}\n`,
          );
        }
      } else if (sub === 'trust' || sub === 'untrust') {
        const [pluginId, revisionId, extra] = args;
        if (
          !pluginId || !revisionId || extra || !uuidPattern.test(pluginId)
          || hasUnexpectedOptions(values, ['project', 'json', 'command-id', 'hook'])
        ) {
          fail(`usage: spaghedag plugin ${sub} <plugin-id> <revision-id> --hook <hook-id>:<definition-sha256> [--hook ...] [--project <id-or-name>] [--json]`);
        }
        const hookSpecs = (values.hook as string[] | undefined) ?? [];
        if (hookSpecs.length === 0) fail('plugin trust/untrust requires at least one exact --hook <hook-id>:<definition-sha256>');
        const hooks = hookSpecs.map((spec) => {
          const separator = spec.lastIndexOf(':');
          const hookId = separator > 0 ? spec.slice(0, separator) : '';
          const hookDefinitionDigest = separator > 0 ? spec.slice(separator + 1) : '';
          if (!/^hook_[0-9a-f]{64}$/.test(hookId) || !/^[0-9a-f]{64}$/.test(hookDefinitionDigest)) {
            fail('--hook must be exact lowercase <hook-id>:<definition-sha256>');
          }
          return { hookId, hookDefinitionDigest };
        });
        if (new Set(hooks.map((item) => item.hookId)).size !== hooks.length) fail('--hook IDs must not be duplicated');
        const projectId = await projectContext();
        const executed = await new PluginRegistryCommandClient(api).execute({
          type: 'plugin.set-hook-trust',
          pluginId: pluginId.toLowerCase(),
          revisionId,
          trusted: sub === 'trust',
          hooks,
        }, {
          commandId: values['command-id'] as string | undefined,
          ...(projectId ? { projectId } : {}),
        });
        const entry = pluginResultEntry(executed);
        if (values.json) process.stdout.write(`${JSON.stringify(executed.result)}\n`);
        else process.stderr.write(
          `${sub === 'trust' ? 'trusted' : 'untrusted'} ${hooks.length} exact hook definition(s)`
            + ` · plugin ${entry.pluginId} · revision ${entry.revisionId}`
            + ` · trust state ${entry.hookTrust.state} · command ${executed.envelope.commandId}\n`
            + 'trust is review metadata, not activation; execution requires a later fresh task-frozen hook plan\n',
        );
      } else {
        fail('usage: spaghedag plugin list|show|inspect|install|enable|disable|trust|untrust|delete ...');
      }
    } catch (error) {
      failError(error);
    }
    return;
  }

  if (positionals[0] === 'mcp') {
    const [, sub, ...args] = positionals;
    const api = new Api(server);
    const projectContext = async (): Promise<string | undefined> => {
      const spec = values.project as string | undefined;
      return spec ? resolveProjectSpec(await api.projects(), spec).id : undefined;
    };
    try {
      if (sub === 'list') {
        const [extra] = args;
        if (extra || hasUnexpectedOptions(values, ['project', 'json'])) {
          fail('usage: spaghedag mcp list [--project <id-or-name>] [--json]');
        }
        const catalog = await api.mcpCatalog(await projectContext());
        if (values.json) process.stdout.write(`${JSON.stringify(catalog)}\n`);
        else process.stdout.write(formatMcpCatalogHuman(catalog));
      } else if (sub === 'show') {
        const [serverId, extra] = args;
        if (!serverId || extra || hasUnexpectedOptions(values, ['project', 'json'])) {
          fail('usage: spaghedag mcp show <stable-server-id> [--project <id-or-name>] [--json]');
        }
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(serverId)) {
          fail('MCP server ID must be a UUID');
        }
        const detail = await api.mcpServer(serverId.toLowerCase(), await projectContext());
        if (detail.server.serverId !== serverId.toLowerCase()) {
          throw new Error('server returned a different MCP stable ID');
        }
        if (values.json) process.stdout.write(`${JSON.stringify(detail)}\n`);
        else process.stdout.write(formatMcpServerHuman(detail));
      } else if (sub === 'add') {
        const [name, extra] = args;
        if (
          !name || extra
          || hasUnexpectedOptions(values, [
            'project', 'json', 'command-id', 'scope', 'transport', 'server-id',
            'stdio-command', 'arg', 'env-ref', 'optional-env-ref', 'url',
            'header-ref', 'optional-header-ref', 'timeout-ms', 'disabled',
          ])
        ) {
          fail('usage: spaghedag mcp add <name> --scope <user|project> --transport <stdio|http|sse> [transport options] [--json]');
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
          fail('MCP name must use at most 64 letters, digits, dots, underscores, or hyphens');
        }
        if (name.toLowerCase() === 'spaghedag-browser') {
          fail('MCP name spaghedag-browser is reserved for the built-in browser bridge');
        }
        const scope = String(values.scope ?? '');
        if (!['user', 'project'].includes(scope)) fail('--scope must be user or project');
        const transportType = String(values.transport ?? '');
        if (!['stdio', 'http', 'sse'].includes(transportType)) {
          fail('--transport must be stdio, http, or sse');
        }
        let projectId: string | undefined;
        if (scope === 'project') {
          if (!values.project) fail('project-scoped MCP add requires --project <id-or-name>');
          projectId = await projectContext();
        } else if (values.project !== undefined) {
          fail('user-scoped MCP add forbids --project; project visibility is not part of a user entry');
        }
        const commandId = String(values['command-id'] ?? randomUUID());
        const serverId = String(values['server-id'] ?? derivedUuid(commandId, 'mcp-server')).toLowerCase();
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(serverId)) {
          fail('--server-id must be a canonical UUID');
        }
        const timeoutMs = values['timeout-ms'] === undefined ? 30_000 : Number(values['timeout-ms']);
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
          fail('--timeout-ms must be an integer from 1000 through 120000 (advisory only)');
        }
        let transport: McpServerInput['transport'];
        if (transportType === 'stdio') {
          if (
            !values['stdio-command']
            || values.url !== undefined
            || values['header-ref']
            || values['optional-header-ref']
          ) {
            fail('stdio MCP requires --stdio-command and forbids --url/--header-ref options');
          }
          const executable = String(values['stdio-command']);
          if (!isAbsolute(executable)) fail('--stdio-command must be an absolute executable path');
          transport = {
            type: 'stdio',
            command: executable,
            args: (values.arg as string[] | undefined) ?? [],
            env: parseMcpReferenceBindings(
              (values['env-ref'] as string[] | undefined) ?? [],
              (values['optional-env-ref'] as string[] | undefined) ?? [],
              'environment',
            ) as McpEnvironmentBinding[],
          };
        } else {
          if (
            !values.url
            || values['stdio-command'] !== undefined
            || values.arg
            || values['env-ref']
            || values['optional-env-ref']
          ) {
            fail(`${transportType} MCP requires --url and forbids --stdio-command/--arg/--env-ref options`);
          }
          let parsedUrl: URL;
          try { parsedUrl = new URL(String(values.url)); }
          catch { fail('--url must be a valid HTTP(S) URL'); }
          if (
            !['http:', 'https:'].includes(parsedUrl.protocol)
            || parsedUrl.username
            || parsedUrl.password
            || parsedUrl.hash
            || parsedUrl.search
          ) {
            fail('--url must use HTTP(S) and cannot contain credentials, a query, or a fragment; use --header-ref for secrets');
          }
          transport = {
            type: transportType as 'http' | 'sse',
            url: parsedUrl.toString(),
            headers: parseMcpReferenceBindings(
              (values['header-ref'] as string[] | undefined) ?? [],
              (values['optional-header-ref'] as string[] | undefined) ?? [],
              'header',
            ) as McpHeaderBinding[],
          };
        }
        const input: McpServerInput = {
          serverId,
          name,
          scope: scope as 'user' | 'project',
          ...(projectId ? { projectId } : {}),
          enabled: values.disabled !== true,
          transport,
          timeoutMs,
        };
        const executed = await new McpRegistryCommandClient(api).execute(
          { type: 'mcp.put', server: input },
          { commandId, ...(projectId ? { projectId } : {}) },
        );
        const entry = mcpResultServer(executed);
        if (values.json) process.stdout.write(`${JSON.stringify(executed.result)}\n`);
        else process.stderr.write(
          `MCP ${entry.name} ${entry.enabled ? 'enabled' : 'disabled'} · ${entry.serverId}`
            + ` · ${entry.scope}/${entry.transport.type} · readiness ${entry.readiness.state}/${entry.readiness.evidence}`
            + ` · timeout hint ${entry.timeoutMs}ms advisory/unenforced · registry ${executed.result.revisionAfter}`
            + ` · command ${executed.envelope.commandId}\n`,
        );
      } else if (sub === 'enable' || sub === 'disable' || sub === 'delete') {
        const [serverId, extra] = args;
        if (
          !serverId || extra
          || hasUnexpectedOptions(values, ['project', 'json', 'command-id'])
        ) {
          fail(`usage: spaghedag mcp ${sub} <stable-server-id> [--project <id-or-name>] [--command-id <uuid>] [--json]`);
        }
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(serverId)) {
          fail('MCP server ID must be a UUID');
        }
        const projectId = await projectContext();
        const intent = sub === 'delete'
          ? { type: 'mcp.delete' as const, serverId: serverId.toLowerCase() }
          : { type: 'mcp.set-enabled' as const, serverId: serverId.toLowerCase(), enabled: sub === 'enable' };
        const executed = await new McpRegistryCommandClient(api).execute(intent, {
          commandId: values['command-id'] as string | undefined,
          ...(projectId ? { projectId } : {}),
        });
        if (values.json) process.stdout.write(`${JSON.stringify(executed.result)}\n`);
        else if (sub === 'delete') process.stderr.write(
          `deleted MCP ${executed.result.result?.deletedServerId} · registry ${executed.result.revisionAfter}`
            + ` · command ${executed.envelope.commandId}\n`,
        );
        else {
          const entry = mcpResultServer(executed);
          process.stderr.write(
            `${entry.enabled ? 'enabled' : 'disabled'} MCP ${entry.name} · ${entry.serverId}`
              + ` · registry ${executed.result.revisionAfter} · command ${executed.envelope.commandId}\n`,
          );
        }
      } else {
        fail('usage: spaghedag mcp list|show|add|enable|disable|delete ...');
      }
    } catch (error) {
      failError(error);
    }
    return;
  }

  if (positionals[0] === 'skills' || positionals[0] === 'commands') {
    const [domain, sub, ...domainArgs] = positionals;
    const extensionId = sub === 'detail' ? domainArgs[0] : undefined;
    const workspaceSpec = sub === 'detail' ? domainArgs[1] : domainArgs[0];
    const extra = sub === 'detail' ? domainArgs[2] : domainArgs[1];
    if (
      !['list', 'detail'].includes(sub ?? '')
      || (sub === 'detail' && !extensionId)
      || extra
      || hasUnexpectedOptions(values, ['project', 'cwd', 'json'])
      || (workspaceSpec && values.project !== undefined)
      || (values.project !== undefined && values.cwd !== undefined)
      || (workspaceSpec && values.cwd !== undefined)
    ) {
      fail(
        `usage: spaghedag ${domain} list [project-id-or-name] [--project <id-or-name>|--cwd <absolute-path>] [--json]`
          + ` | spaghedag ${domain} detail <stable-id> [project-id-or-name] [--project <id-or-name>|--cwd <absolute-path>] [--json]`,
      );
    }
    const api = new Api(server);
    try {
      const explicitProject = workspaceSpec ?? (values.project as string | undefined);
      const explicitCwd = values.cwd as string | undefined;
      let workspace: { projectId: string } | { cwd: string };
      if (explicitProject) {
        workspace = { projectId: resolveProjectSpec(await api.projects(), explicitProject).id };
      } else if (explicitCwd) {
        if (!isAbsolute(explicitCwd)) fail('--cwd for a live extension catalog must be absolute');
        workspace = { cwd: explicitCwd };
      } else {
        const persisted = loadProjectId();
        if (!persisted) {
          fail(`no workspace selected; pass a trusted project or --cwd to spaghedag ${domain} ${sub}`);
        }
        workspace = { projectId: resolveProjectSpec(await api.projects(), persisted).id };
      }
      if (sub === 'detail') {
        const detail = await api.extensionDetail(extensionId!, workspace);
        const expectedKind = domain === 'skills' ? 'skill' : 'command';
        if (
          detail.entry.id !== extensionId
          || detail.entry.kind !== expectedKind
          || detail.frozen
          || detail.sourceDivergence !== 'live'
          || detail.taskId !== undefined
        ) {
          throw new Error(`server returned mismatched live ${expectedKind} detail`);
        }
        if (values.json) process.stdout.write(`${JSON.stringify(detail)}\n`);
        else process.stdout.write(formatExtensionDetailHuman(detail));
      } else {
        const catalog = await api.extensions(workspace);
        if (values.json) process.stdout.write(`${JSON.stringify(catalog)}\n`);
        else process.stdout.write(formatExtensionCatalogHuman(catalog, {
          kind: domain === 'skills' ? 'skill' : 'command',
        }));
      }
    } catch (error) {
      failError(error);
    }
    return;
  }

  if (positionals[0] === 'command') {
    const [, sub, id, extra] = positionals;
    if (sub !== 'status' || !id || extra) {
      fail('usage: spaghedag command status <command-id> [--json]');
    }
    try {
      const lookup = await new TaskCommandClient(new Api(server)).status(id);
      if (values.json) process.stdout.write(`${JSON.stringify(lookup)}\n`);
      else process.stdout.write(`${formatCommandLookup(lookup)}\n`);
    } catch (error) {
      failError(error);
    }
    return;
  }

  if (positionals[0] === 'approval') {
    const [, sub, taskId, requestId, optionId, extra] = positionals;
    const commands = new TaskCommandClient(new Api(server));
    try {
      if (sub === 'resolve' && taskId && requestId && optionId && !extra) {
        const command = await commands.forTask(
          taskId,
          { type: 'approval.resolve', requestId, optionId },
          values['command-id'] as string | undefined,
        );
        process.stdout.write(`approval resolved: ${requestId} (command ${command.envelope.commandId})\n`);
      } else if (sub === 'cancel' && taskId && requestId && !optionId) {
        const command = await commands.forTask(
          taskId,
          { type: 'approval.cancel', requestId },
          values['command-id'] as string | undefined,
        );
        process.stdout.write(`approval cancelled: ${requestId} (command ${command.envelope.commandId})\n`);
      } else {
        fail(
          'usage: spaghedag approval resolve <run-id> <request-id> <option-id> | approval cancel <run-id> <request-id>',
        );
      }
    } catch (error) {
      failError(error);
    }
    return;
  }

  if (positionals[0] === 'task') {
    const [, sub, ...args] = positionals;
    const api = new Api(server);
    try {
      if (sub === 'goal') {
        const [operation, taskId, ...goalArgs] = args;
        const commands = new TaskCommandClient(api);
        if (operation === 'show' || operation === 'list') {
          const [goalId, extra] = goalArgs;
          if (!taskId || extra || hasUnexpectedOptions(values, ['json'])) {
            fail('usage: spaghedag task goal show <run-id> [goal-id] [--json]');
          }
          if (goalId) {
            const goal = await api.taskGoal(taskId, goalId);
            if (values.json) process.stdout.write(`${JSON.stringify(goal)}\n`);
            else process.stdout.write(formatTaskGoalDetailHuman(goal));
          } else {
            const goals = await api.taskGoals(taskId);
            if (values.json) process.stdout.write(`${JSON.stringify(goals)}\n`);
            else process.stdout.write(formatTaskGoalsHuman(goals));
          }
        } else if (operation === 'set') {
          const objective = goalArgs.join(' ').trim();
          if (
            !taskId
            || !objective
            || hasUnexpectedOptions(values, [
              'json', 'command-id', 'goal-id', 'max-turns', 'max-input-tokens',
              'max-output-tokens', 'max-elapsed-ms', 'verification', 'criterion',
            ])
          ) {
            fail('usage: spaghedag task goal set <run-id> <objective> [budget/verification options] [--json]');
          }
          const verificationMode = String(values.verification ?? 'optional');
          if (!['required', 'optional'].includes(verificationMode)) {
            fail('--verification must be required or optional');
          }
          const criteria = (values.criterion as string[] | undefined) ?? [];
          const before = await api.taskGoals(taskId);
          const identity = commandAndResourceId(values, 'goal-id', 'goal');
          const executed = await commands.forTask(taskId, {
            type: 'goal.set',
            goalId: identity.resourceId,
            objective,
            budget: goalBudgetFromOptions(values),
            verification: { required: verificationMode === 'required', criteria },
          }, identity.commandId, before.taskRevision);
          const goal = validateTaskGoalRecord(executed.result.result, taskId, identity.resourceId);
          if (values.json) process.stdout.write(`${JSON.stringify(goal)}\n`);
          else process.stderr.write(
            `created active goal ${goal.goalId} for task ${taskId} · verification ${goal.verification.required ? 'required' : 'optional'}:${goal.verification.status}`
              + ` · command ${executed.envelope.commandId}\n`,
          );
        } else if (operation === 'update') {
          const [goalId, requestedState, extra] = goalArgs;
          if (
            !taskId || !goalId || !requestedState || extra
            || hasUnexpectedOptions(values, ['json', 'command-id', 'reason'])
          ) {
            fail('usage: spaghedag task goal update <run-id> <goal-id> <active|paused|blocked|complete|cancelled> [--reason <text>] [--json]');
          }
          if (!['active', 'paused', 'blocked', 'complete', 'cancelled'].includes(requestedState)) {
            fail('goal state must be active, paused, blocked, complete, or cancelled');
          }
          const before = await api.taskGoals(taskId);
          const commandId = String(values['command-id'] ?? randomUUID());
          const executed = await commands.forTask(taskId, {
            type: 'goal.update',
            goalId,
            state: requestedState as TaskGoalState,
            ...(values.reason !== undefined ? { reason: String(values.reason) } : {}),
          }, commandId, before.taskRevision);
          const goal = validateTaskGoalDetail(executed.result.result, taskId, goalId);
          if (values.json) process.stdout.write(`${JSON.stringify(goal)}\n`);
          else process.stderr.write(
            `goal ${goal.goalId} is ${goal.state} · operator queue remains available; automatic goal driving is unsupported`
              + ` · command ${executed.envelope.commandId}\n`,
          );
        } else if (operation === 'evidence') {
          const [goalId, visibleKind, outcome, ...summaryParts] = goalArgs;
          const summary = summaryParts.join(' ').trim();
          const evidenceIds = (values['evidence-id'] as string[] | undefined) ?? [];
          if (
            !taskId || !goalId || !visibleKind || !outcome || !summary || evidenceIds.length > 1
            || hasUnexpectedOptions(values, [
              'json', 'command-id', 'evidence-id', 'event-seq', 'artifact-id',
            ])
          ) {
            fail('usage: spaghedag task goal evidence <run-id> <goal-id> <event|test|artifact|operator-note> <supports|contradicts|neutral> <summary> [provenance options] [--json]');
          }
          const kind = visibleKind === 'operator-note' ? 'operator_note' : visibleKind;
          if (!['event', 'test', 'artifact', 'operator_note'].includes(kind)) {
            fail('evidence kind must be event, test, artifact, or operator-note');
          }
          if (!['supports', 'contradicts', 'neutral'].includes(outcome)) {
            fail('evidence outcome must be supports, contradicts, or neutral');
          }
          const eventSeq = positiveSafeInteger(values['event-seq'], 'event-seq');
          const artifactId = values['artifact-id'] === undefined
            ? undefined
            : String(values['artifact-id']);
          if (kind === 'event' && (eventSeq === undefined || artifactId !== undefined)) {
            fail('event evidence requires --event-seq and forbids --artifact-id');
          }
          if (kind === 'artifact' && (artifactId === undefined || eventSeq !== undefined)) {
            fail('artifact evidence requires --artifact-id and forbids --event-seq');
          }
          if ((kind === 'test' || kind === 'operator_note') && (eventSeq !== undefined || artifactId !== undefined)) {
            fail('test and operator-note evidence forbid --event-seq and --artifact-id');
          }
          const before = await api.taskGoals(taskId);
          const identity = commandAndResourceId(
            { ...values, 'evidence-resource-id': evidenceIds[0] },
            'evidence-resource-id',
            'goal-evidence',
          );
          const evidence: GoalEvidenceInput = {
            evidenceId: identity.resourceId,
            kind: kind as GoalEvidenceInput['kind'],
            summary,
            outcome: outcome as GoalEvidenceInput['outcome'],
            ...(eventSeq !== undefined ? { eventSeq } : {}),
            ...(artifactId !== undefined ? { artifactId } : {}),
          };
          const executed = await commands.forTask(taskId, {
            type: 'goal.update', goalId, evidence,
          }, identity.commandId, before.taskRevision);
          const goal = validateTaskGoalDetail(executed.result.result, taskId, goalId);
          if (values.json) process.stdout.write(`${JSON.stringify(goal)}\n`);
          else process.stderr.write(
            `recorded ${evidence.outcome} ${visibleKind} evidence ${evidence.evidenceId} on goal ${goalId}`
              + ` · command ${executed.envelope.commandId}\n`,
          );
        } else if (operation === 'verify') {
          const [goalId, requestedStatus, ...summaryParts] = goalArgs;
          const summary = summaryParts.join(' ').trim();
          if (
            !taskId || !goalId || !requestedStatus
            || hasUnexpectedOptions(values, ['json', 'command-id', 'evidence-id'])
          ) {
            fail('usage: spaghedag task goal verify <run-id> <goal-id> <pending|verified|failed> [summary] [--evidence-id <id>...] [--json]');
          }
          if (!['pending', 'verified', 'failed'].includes(requestedStatus)) {
            fail('verification status must be pending, verified, or failed');
          }
          const before = await api.taskGoals(taskId);
          const commandId = String(values['command-id'] ?? randomUUID());
          const executed = await commands.forTask(taskId, {
            type: 'goal.update',
            goalId,
            verification: {
              status: requestedStatus as TaskGoalVerificationStatus,
              evidenceIds: (values['evidence-id'] as string[] | undefined) ?? [],
              ...(summary ? { summary } : {}),
            },
          }, commandId, before.taskRevision);
          const goal = validateTaskGoalDetail(executed.result.result, taskId, goalId);
          if (values.json) process.stdout.write(`${JSON.stringify(goal)}\n`);
          else process.stderr.write(
            `goal ${goalId} verification ${goal.verification.status} · evidence ${goal.verification.evidenceIds.length}`
              + ` · command ${executed.envelope.commandId}\n`,
          );
        } else if (operation === 'budget') {
          const [goalId, extra] = goalArgs;
          if (
            !taskId || !goalId || extra
            || hasUnexpectedOptions(values, [
              'json', 'command-id', 'max-turns', 'max-input-tokens',
              'max-output-tokens', 'max-elapsed-ms',
            ])
          ) {
            fail('usage: spaghedag task goal budget <run-id> <goal-id> [budget options] [--json]');
          }
          const before = await api.taskGoals(taskId);
          const commandId = String(values['command-id'] ?? randomUUID());
          const executed = await commands.forTask(taskId, {
            type: 'goal.update', goalId,
            budget: { mode: 'replace', limits: goalBudgetFromOptions(values) },
          }, commandId, before.taskRevision);
          const goal = validateTaskGoalDetail(executed.result.result, taskId, goalId);
          if (values.json) process.stdout.write(`${JSON.stringify(goal)}\n`);
          else process.stderr.write(
            `replaced budget for goal ${goalId} · blank limits removed · command ${executed.envelope.commandId}\n`,
          );
        } else {
          fail('usage: spaghedag task goal show|set|update|evidence|verify|budget ...');
        }
      } else if (sub === 'lineage') {
        const [taskId, extra] = args;
        if (!taskId || extra || hasUnexpectedOptions(values, ['json'])) {
          fail('usage: spaghedag task lineage <run-id> [--json]');
        }
        const lineage = await api.taskLineage(taskId);
        if (values.json) process.stdout.write(`${JSON.stringify(lineage)}\n`);
        else process.stdout.write(formatTaskLineageHuman(lineage));
      } else if (sub === 'fork') {
        const [taskId, extra] = args;
        if (
          !taskId || extra
          || hasUnexpectedOptions(values, [
            'json', 'command-id', 'at-turn', 'workspace', 'goals', 'child-task-id',
          ])
        ) {
          fail('usage: spaghedag task fork <run-id> --at-turn <turn-id> [--workspace git-worktree] [--goals none|active|all] [--json]');
        }
        const baseTurnId = String(values['at-turn'] ?? '');
        if (!baseTurnId) fail('--at-turn is required and must name the exact latest completed turn');
        const workspace = String(values.workspace ?? 'git-worktree');
        if (workspace !== 'git-worktree') {
          fail('--workspace must be git-worktree; shared writable forks are unsupported');
        }
        const goals = String(values.goals ?? 'none');
        if (!['none', 'active', 'all'].includes(goals)) fail('--goals must be none, active, or all');
        const lineage = await api.taskLineage(taskId);
        if (!lineage.capabilities.isolatedGitWorktree) {
          throw new Error('isolated Git worktree forks are unsupported for this task');
        }
        if (!lineage.eligibility.canFork || !lineage.eligibleBoundary) {
          throw new Error(`task cannot fork${lineage.eligibility.reason ? `: ${lineage.eligibility.reason}` : ''}`);
        }
        if (lineage.eligibleBoundary.baseTurnId !== baseTurnId) {
          throw new Error(
            `--at-turn ${baseTurnId} is not the exact latest completed boundary ${lineage.eligibleBoundary.baseTurnId}`,
          );
        }
        if (lineage.headSeq !== lineage.eligibleBoundary.headSeq) {
          throw new Error('lineage preflight is internally inconsistent: boundary head does not match task head');
        }
        const identity = commandAndResourceId(values, 'child-task-id', 'fork-child');
        const executed = await new TaskCommandClient(api).forTask(taskId, {
          type: 'task.fork',
          childTaskId: identity.resourceId,
          baseTurnId,
          expectedHeadSeq: lineage.headSeq,
          goalInheritance: goals as TaskForkGoalInheritance,
          isolation: 'isolated_git_worktree',
        }, identity.commandId, lineage.taskRevision);
        const result = validateTaskForkResult(executed.result, identity.resourceId);
        if (values.json) process.stdout.write(`${JSON.stringify(result)}\n`);
        else process.stderr.write(
          `forked child task ${result.childTaskId} from ${result.parentTaskId} as a conversation checkpoint (not rollback)`
            + ` · turn ${result.baseTurnId}@${result.baseEventSeq}`
            + ` · isolated Git worktree ${result.worktree.path} · goals ${result.goalInheritance}`
            + ` · excluded queued prompts, active turn, provider sessions, pending approvals, unresolved effects, recovery state, and background work`
            + ` · command ${executed.envelope.commandId}\n`,
        );
      } else if (sub === 'context') {
        const [taskId, extra] = args;
        if (!taskId || extra || hasUnexpectedOptions(values, ['json', 'revision'])) {
          fail('usage: spaghedag task context <run-id> [--revision <revision-id>] [--json]');
        }
        if (values.revision !== undefined) {
          const revisionId = String(values.revision);
          const revision = await api.taskContextRevision(taskId, revisionId);
          if (values.json) process.stdout.write(`${JSON.stringify(revision)}\n`);
          else process.stdout.write(formatTaskContextRevisionHuman(revision));
        } else {
          const context = await api.taskContext(taskId);
          if (values.json) process.stdout.write(`${JSON.stringify(context)}\n`);
          else process.stdout.write(formatTaskContextHuman(context));
        }
      } else if (sub === 'compact') {
        const [taskId, ...summaryParts] = args;
        const summary = summaryParts.join(' ').trim();
        if (
          !taskId || !summary
          || hasUnexpectedOptions(values, [
            'json', 'command-id', 'reason', 'summary-source-event', 'context-revision-id',
          ])
        ) {
          fail('usage: spaghedag task compact <run-id> <manual-summary> [--reason <text>] [--summary-source-event <seq>] [--json]');
        }
        const context = await api.taskContext(taskId);
        if (!context.capabilities.manualCompaction || context.capabilities.providerContextReduction !== 'fresh_session_replay') {
          throw new Error('manual fresh-session replay compaction is unsupported for this task');
        }
        if (!context.eligibility.canCompact) {
          throw new Error(`task cannot compact context${context.eligibility.reason ? `: ${context.eligibility.reason}` : ''}`);
        }
        const identity = commandAndResourceId(values, 'context-revision-id', 'context-revision');
        const summarySourceEventSeq = positiveSafeInteger(
          values['summary-source-event'],
          'summary-source-event',
        );
        const executed = await new TaskCommandClient(api).forTask(taskId, {
          type: 'context.compact',
          contextRevisionId: identity.resourceId,
          baseContextRevisionId: context.activeContextRevisionId,
          expectedHeadSeq: context.eligibility.headSeq,
          summary,
          ...(values.reason !== undefined ? { reason: String(values.reason) } : {}),
          ...(summarySourceEventSeq !== undefined ? { summarySourceEventSeq } : {}),
        }, identity.commandId, context.taskRevision);
        const revision = validateTaskContextRevisionDetail(
          executed.result.result,
          taskId,
          identity.resourceId,
        );
        if (values.json) process.stdout.write(`${JSON.stringify(revision)}\n`);
        else process.stderr.write(
          `activated context revision ${revision.contextRevisionId} by fresh-session replay`
            + ` · structural hashes verified · semantic status unverified · transcript retained`
            + ` · command ${executed.envelope.commandId}\n`,
        );
      } else if (sub === 'queue') {
        const [operationOrTask, ...queueArgs] = args;
        if (operationOrTask === 'list') {
          const [id, extra] = queueArgs;
          if (!id || extra || values.wait) fail('usage: spaghedag task queue list <run-id> [--json]');
          const control = await api.taskControl(id);
          if (values.json) process.stdout.write(`${JSON.stringify(control)}\n`);
          else process.stderr.write(formatTaskControlHuman(control));
        } else if (operationOrTask === 'cancel') {
          const [id, queueItemId, extra] = queueArgs;
          if (!id || !queueItemId || extra || values.wait) {
            fail('usage: spaghedag task queue cancel <run-id> <queue-item-id> [--json]');
          }
          const control = await api.taskControl(id);
          const executed = await new TaskCommandClient(api).forTask(
            id,
            { type: 'prompt.cancel', queueItemId },
            values['command-id'] as string | undefined,
            control.taskRevision,
          );
          if (values.json) process.stdout.write(`${JSON.stringify(executed.result)}\n`);
          else process.stderr.write(`cancelled queue item ${queueItemId} · command ${executed.envelope.commandId}\n`);
        } else if (operationOrTask === 'pause' || operationOrTask === 'resume') {
          const [id, extra] = queueArgs;
          if (!id || extra || values.wait) {
            fail(`usage: spaghedag task queue ${operationOrTask} <run-id> [--json]`);
          }
          const control = await api.taskControl(id);
          const executed = await new TaskCommandClient(api).forTask(
            id,
            { type: operationOrTask === 'pause' ? 'queue.pause' : 'queue.resume' },
            values['command-id'] as string | undefined,
            control.taskRevision,
          );
          if (values.json) process.stdout.write(`${JSON.stringify(executed.result)}\n`);
          else process.stderr.write(
            `queue ${operationOrTask === 'pause' ? 'paused' : 'resumed'} for task ${id}`
              + ` · command ${executed.envelope.commandId}\n`,
          );
        } else {
          const id = operationOrTask;
          if (!id) {
            fail('usage: spaghedag task queue <run-id> [prompt|-p <prompt>|--prompt-stdin] [--node <node-id>] [--wait]');
          }
          const inlinePrompt = queueArgs.join(' ').trim();
          if (inlinePrompt && hasPromptSource) {
            fail('inline queue prompt cannot be combined with -p/--prompt or --prompt-stdin');
          }
          if (!inlinePrompt && !hasPromptSource) {
            fail('task queue requires an inline prompt, -p/--prompt, or --prompt-stdin');
          }
          let timeoutMs: number | undefined;
          if (values.timeout !== undefined) {
            const seconds = Number(values.timeout);
            if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 604_800) {
              fail('--timeout must be a positive number of seconds no greater than 604800');
            }
            timeoutMs = Math.max(1, Math.ceil(seconds * 1_000));
          }
          const gitDiffMode = (values['git-diff-mode'] ?? 'both') as string;
          if (!['working', 'staged', 'both'].includes(gitDiffMode)) {
            fail('--git-diff-mode must be working, staged, or both');
          }
          const output = values.output as string | undefined;
          if (output !== undefined && !['human', 'jsonl', 'final'].includes(output)) {
            fail('--output must be human, jsonl, or final');
          }
          if (output !== undefined && (values.json || values['json-legacy'])) {
            fail('--output cannot be combined with --json or --json-legacy');
          }
          const signalController = new AbortController();
          const onSigint = (): void => signalController.abort('SIGINT');
          const onSigterm = (): void => signalController.abort('SIGTERM');
          process.once('SIGINT', onSigint);
          process.once('SIGTERM', onSigterm);
          try {
            process.exitCode = await runHeadless({
              server,
              resume: id,
              prompt: inlinePrompt || values.prompt as string | undefined,
              promptStdin: values['prompt-stdin'] as boolean,
              queue: true,
              wait: values.wait === true,
              node: values.node as string | undefined,
              json: values.json as boolean,
              jsonLegacy: values['json-legacy'] as boolean,
              output: output as 'human' | 'jsonl' | 'final' | undefined,
              laneTags: values['lane-tags'] as boolean,
              timeoutMs,
              signal: signalController.signal,
              commandId: values['command-id'] as string | undefined,
              skills: values.skill as string[] | undefined,
              commands: values.command as string[] | undefined,
              skillArgs: values['skill-arg'] as string[] | undefined,
              commandArgs: values['command-arg'] as string[] | undefined,
              implicitSkills: values['implicit-skills'] as 'allow' | 'deny' | undefined,
              files: values.file as string[] | undefined,
              folders: values.folder as string[] | undefined,
              uploads: values.upload as string[] | undefined,
              images: values.image as string[] | undefined,
              gitDiffs: values['git-diff'] as string[] | undefined,
              gitDiffMode: gitDiffMode as 'working' | 'staged' | 'both',
              taskRefs: values['task-ref'] as string[] | undefined,
              eventRefs: values['event-ref'] as string[] | undefined,
            });
          } finally {
            process.removeListener('SIGINT', onSigint);
            process.removeListener('SIGTERM', onSigterm);
          }
        }
      } else if (sub === 'interrupt') {
        const [id, turnId, extra] = args;
        if (!id || !turnId || extra || values.wait) {
          fail('usage: spaghedag task interrupt <run-id> <turn-id> [--json]');
        }
        const control = await api.taskControl(id);
        const executed = await new TaskCommandClient(api).forTask(
          id,
          { type: 'turn.interrupt', turnId },
          values['command-id'] as string | undefined,
          control.taskRevision,
        );
        if (values.json) process.stdout.write(`${JSON.stringify(executed.result)}\n`);
        else process.stderr.write(`interrupt requested for turn ${turnId} · command ${executed.envelope.commandId}\n`);
      } else if (sub === 'steer') {
        const [id, rawTurnId, rawNodeId, ...promptParts] = args;
        const output = values.output as string | undefined;
        if (
          !id
          || !rawTurnId
          || !rawNodeId
          || promptParts.length === 0
          || hasUnexpectedOptions(values, ['json', 'output', 'command-id'])
          || (output !== undefined && !['human', 'jsonl'].includes(output))
          || (values.json && output !== undefined)
        ) {
          fail('usage: spaghedag task steer <run-id> <exact-turn-id> <exact-node-id> <text> [--command-id <uuid>] [--json|--output jsonl]');
        }
        const turnId = canonicalSteerTurnId(rawTurnId);
        const nodeId = validateSteerNodeId(rawNodeId);
        const prompt = validateSteerPrompt(promptParts.join(' '));
        const commandId = values['command-id'] as string | undefined;
        const local = commandId ? loadLocalCommand(commandId) : undefined;
        const control = local ? undefined : await api.taskControl(id);
        if (control) exactReadySteerTarget(control, turnId, nodeId);
        const executed = await new TaskCommandClient(api).steerForTask(
          id,
          { type: 'turn.steer', turnId, nodeId, prompt },
          commandId,
          control?.taskRevision,
        );
        const result = validateTaskTurnSteerResult(executed.result, { turnId, nodeId, prompt });
        if (values.json || output === 'jsonl') {
          process.stdout.write(`${JSON.stringify(executed.result)}\n`);
        } else {
          process.stderr.write(formatTaskTurnSteerHuman(executed.result, result));
        }
      } else if (sub === 'list') {
        if (values.all && values.archived) fail('--all and --archived are mutually exclusive');
        let projectId: string | undefined;
        if (typeof values.project === 'string' && values.project.trim()) {
          projectId = resolveProjectSpec(await api.projects(true), values.project).id;
        }
        const archived = values.all ? 'all' : values.archived ? true : false;
        const query = args.join(' ').trim();
        const [runs, projects] = await Promise.all([
          api.runs({ ...(query ? { q: query } : {}), ...(projectId ? { projectId } : {}), archived }),
          api.projects(true),
        ]);
        if (runs.length === 0) {
          process.stdout.write('(no matching tasks)\n');
          return;
        }
        process.stdout.write('   status      title · project · id\n');
        for (const run of runs) process.stdout.write(`${formatTaskLine(run, projects)}\n`);
        process.stdout.write('★ pinned · A archived\n');
      } else if (sub === 'rename') {
        const [id, ...titleParts] = args;
        const title = titleParts.join(' ').trim();
        if (!id || !title) fail('usage: spaghedag task rename <run-id> <title>');
        const executed = await new TaskCommandClient(api).forTask(
          id,
          { type: 'task.rename', title },
          values['command-id'] as string | undefined,
        );
        const run = commandRunResult(executed.result.result);
        process.stdout.write(`renamed: ${formatTaskLine(run, await api.projects(true))}\n`);
      } else if (sub === 'pin' || sub === 'unpin') {
        const [id, extra] = args;
        if (!id || extra) fail(`usage: spaghedag task ${sub} <run-id>`);
        const executed = await new TaskCommandClient(api).forTask(
          id,
          { type: 'task.pin', pinned: sub === 'pin' },
          values['command-id'] as string | undefined,
        );
        const run = commandRunResult(executed.result.result);
        process.stdout.write(`${sub === 'pin' ? 'pinned' : 'unpinned'}: ${formatTaskLine(run, await api.projects(true))}\n`);
      } else if (sub === 'archive' || sub === 'restore') {
        const [id, extra] = args;
        if (!id || extra) fail(`usage: spaghedag task ${sub} <run-id>`);
        const executed = await new TaskCommandClient(api).forTask(
          id,
          { type: sub === 'archive' ? 'task.archive' : 'task.restore' },
          values['command-id'] as string | undefined,
        );
        const run = commandRunResult(executed.result.result);
        process.stdout.write(`${sub === 'archive' ? 'archived' : 'restored'}: ${formatTaskLine(run, await api.projects(true))}\n`);
      } else if (sub === 'stop') {
        const [id, extra] = args;
        if (!id || extra) fail('usage: spaghedag task stop <run-id>');
        const command = await new TaskCommandClient(api).forTask(
          id,
          { type: 'task.stop' },
          values['command-id'] as string | undefined,
        );
        process.stdout.write(`stop requested for task ${id} (command ${command.envelope.commandId})\n`);
      } else if (sub === 'recover') {
        const [id, extra] = args;
        if (!id || extra) fail('usage: spaghedag task recover <run-id>');
        const command = await new TaskCommandClient(api).forTask(
          id,
          { type: 'task.recover' },
          values['command-id'] as string | undefined,
        );
        const result = command.result.result as {
          runId?: unknown;
          recoveredFromCheckpointId?: unknown;
          frontier?: unknown;
        } | undefined;
        const frontier = result?.frontier && typeof result.frontier === 'object'
          ? String((result.frontier as { nodeId?: unknown }).nodeId ?? 'verified frontier')
          : String(result?.frontier ?? 'verified frontier');
        process.stdout.write(
          `recovery started for task ${String(result?.runId ?? id)} at ${frontier}`
          + ` (checkpoint ${String(result?.recoveredFromCheckpointId ?? 'verified')}; command ${command.envelope.commandId})\n`,
        );
      } else if (sub === 'instructions') {
        const [id, extra] = args;
        const hasUnexpectedOption = Object.entries(values).some(([key, value]) => (
          !['json', 'help', 'version'].includes(key)
          && value !== undefined
          && value !== false
        ));
        if (!id || extra || hasUnexpectedOption) {
          fail('usage: spaghedag task instructions <run-id> [--json]');
        }
        const resolution = await api.taskInstructions(id);
        if (values.json) process.stdout.write(`${JSON.stringify(resolution)}\n`);
        else process.stdout.write(formatTaskInstructionsHuman(resolution));
      } else if (sub === 'skills' || sub === 'commands') {
        const [id, extra] = args;
        if (!id || extra || hasUnexpectedOptions(values, ['json'])) {
          fail(`usage: spaghedag task ${sub} <run-id> [--json]`);
        }
        const catalog = await api.taskExtensions(id);
        if (catalog.taskId !== id) throw new Error('server returned an extension catalog for a different task');
        if (values.json) process.stdout.write(`${JSON.stringify(catalog)}\n`);
        else process.stdout.write(formatExtensionCatalogHuman(catalog, {
          kind: sub === 'skills' ? 'skill' : 'command',
        }));
      } else if (sub === 'extension') {
        const [id, extensionId, extra] = args;
        if (!id || !extensionId || extra || hasUnexpectedOptions(values, ['json'])) {
          fail('usage: spaghedag task extension <run-id> <stable-extension-id> [--json]');
        }
        const detail = await api.taskExtensionDetail(id, extensionId);
        if (detail.taskId !== id || detail.entry.id !== extensionId) {
          throw new Error('server returned mismatched extension detail');
        }
        if (values.json) process.stdout.write(`${JSON.stringify(detail)}\n`);
        else process.stdout.write(formatExtensionDetailHuman(detail));
      } else if (sub === 'invocations') {
        const [id, extra] = args;
        if (!id || extra || hasUnexpectedOptions(values, ['json'])) {
          fail('usage: spaghedag task invocations <run-id> [--json]');
        }
        const invocations = await api.taskExtensionInvocations(id);
        if (invocations.taskId !== id) {
          throw new Error('server returned extension invocations for a different task');
        }
        if (values.json) process.stdout.write(`${JSON.stringify(invocations)}\n`);
        else process.stdout.write(formatExtensionInvocationsHuman(invocations));
      } else if (sub === 'plugins') {
        const [id, extra] = args;
        if (!id || extra || hasUnexpectedOptions(values, ['json'])) {
          fail('usage: spaghedag task plugins <run-id> [--json]');
        }
        const catalog = await api.taskPlugins(id);
        if (values.json) process.stdout.write(`${JSON.stringify(catalog)}\n`);
        else process.stdout.write(formatTaskPluginCatalogHuman(catalog));
      } else if (sub === 'agent-profiles') {
        const [id, extra] = args;
        if (!id || extra || hasUnexpectedOptions(values, ['json'])) {
          fail('usage: spaghedag task agent-profiles <run-id> [--json]');
        }
        const catalog = await api.taskAgentProfiles(id);
        if (values.json) process.stdout.write(`${JSON.stringify(catalog)}\n`);
        else process.stdout.write(`${formatTaskAgentProfilesHuman(catalog)}\n`);
      } else if (sub === 'hooks') {
        const [operationOrId, taskOrExtra, activationOrExtra, trailing] = args;
        if (operationOrId === 'list') {
          const taskId = taskOrExtra;
          if (!taskId || activationOrExtra || trailing || hasUnexpectedOptions(values, ['json', 'before-seq', 'after-seq', 'limit'])) {
            fail('usage: spaghedag task hooks list <run-id> [--before-seq <seq>|--after-seq <seq>] [--limit <1..100>] [--json]');
          }
          if (values['before-seq'] !== undefined && values['after-seq'] !== undefined) {
            fail('--before-seq and --after-seq are mutually exclusive');
          }
          const beforeSeq = positiveSafeInteger(values['before-seq'], 'before-seq');
          const afterSeq = positiveSafeInteger(values['after-seq'], 'after-seq');
          const limit = positiveSafeInteger(values.limit, 'limit');
          if (limit !== undefined && limit > 100) fail('--limit must be between 1 and 100');
          const list = await api.taskHookActivations(taskId, { beforeSeq, afterSeq, limit });
          if (values.json) process.stdout.write(`${JSON.stringify(list)}\n`);
          else process.stdout.write(formatTaskHookActivationListHuman(list));
        } else if (operationOrId === 'detail') {
          const taskId = taskOrExtra;
          const activationId = activationOrExtra;
          if (!taskId || !activationId || trailing || hasUnexpectedOptions(values, ['json'])) {
            fail('usage: spaghedag task hooks detail <run-id> <activation-id> [--json]');
          }
          const detail = await api.taskHookActivation(taskId, activationId);
          if (values.json) process.stdout.write(`${JSON.stringify(detail)}\n`);
          else process.stdout.write(formatTaskHookActivationDetailHuman(detail));
        } else {
          const taskId = operationOrId;
          if (!taskId || taskOrExtra || activationOrExtra || trailing || hasUnexpectedOptions(values, ['json'])) {
            fail('usage: spaghedag task hooks <run-id> [--json] | task hooks list <run-id> [...] | task hooks detail <run-id> <activation-id> [--json]');
          }
          const view = await api.taskHooks(taskId);
          if (values.json) process.stdout.write(`${JSON.stringify(view)}\n`);
          else process.stdout.write(formatTaskHookViewHuman(view));
        }
      } else if (sub === 'export') {
        const [id, file, extra] = args;
        if (!id || extra) fail('usage: spaghedag task export <run-id> [file] [--force]');
        const bundle = await api.exportRun(id);
        const target = writeTaskExport(file ?? defaultTaskExportPath(id), bundle, {
          force: values.force === true,
        });
        process.stdout.write(`exported task ${id}: ${target}\n`);
      } else {
        fail(
          'usage: spaghedag task list [query] [--all|--archived] | queue <run> [prompt] [--wait] | queue list|cancel|pause|resume ... | interrupt <run> <turn> | steer <run> <turn> <node> <text> | rename <run> <title> | pin|unpin <run> | archive|restore <run> | stop <run> | recover <run> | instructions <run> [--json] | skills|commands <run> [--json] | extension <run> <id> [--json] | invocations <run> [--json] | plugins|agent-profiles <run> [--json] | hooks <run>|list|detail ... | export <run> [file] [--force]',
        );
      }
    } catch (err) {
      failError(err);
    }
    return;
  }

  if (positionals[0] === 'project') {
    const [, sub, ...args] = positionals;
    const api = new Api(server);
    try {
      if (sub === 'list') {
        const projects = await api.projects();
        const activeId = loadProjectId();
        if (projects.length === 0) {
          process.stdout.write('(no trusted projects)\n');
          return;
        }
        for (const project of projects) {
          const marker = project.id === activeId ? '*' : ' ';
          const branch = project.branch ? ` · ${project.branch}` : '';
          process.stdout.write(
            `${marker} ${project.id.padEnd(42)} ${project.name}${branch}\n  ${project.root}\n`,
          );
        }
      } else if (sub === 'add') {
        const [root, ...nameParts] = args;
        if (!root || !isAbsolute(root)) {
          fail('usage: spaghedag project add <absolute-path> [name]');
        }
        const name = nameParts.join(' ').trim();
        const project = await api.addProject({
          root,
          ...(name ? { name } : {}),
          trusted: true,
        });
        process.stdout.write(`project added: ${project.name} (${project.id})\n${project.root}\n`);
      } else if (sub === 'use') {
        const spec = args.join(' ').trim();
        if (!spec) fail('usage: spaghedag project use <id-or-name>');
        const project = resolveProjectSpec(await api.projects(), spec);
        saveProjectId(project.id);
        process.stdout.write(`active project: ${project.name} (${project.id})\n${project.root}\n`);
      } else {
        fail(
          'usage: spaghedag project list | spaghedag project add <absolute-path> [name] | spaghedag project use <id-or-name>',
        );
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    return;
  }

  const hasHeadlessOnlyOption = Boolean(
    values.model
    || values.effort
    || values.graph
    || values.node
    || values.cwd
    || values.approval
    || values.browser
    || values.mcp
    || values['mcp-server']
    || values.plugins
    || values.plugin
    || values.output
    || values.timeout
    || values.json
    || values['json-legacy']
    || values['lane-tags']
    || values['command-id']
    || values.skill
    || values.command
    || values['skill-arg']
    || values['command-arg']
    || values['implicit-skills']
    || values.queue
    || values.wait,
  );
  if (
    positionals.length === 0
    && hasHeadlessOnlyOption
    && values.prompt === undefined
    && !values['prompt-stdin']
    && values.resume === undefined
  ) {
    fail('headless options require -p/--prompt, --prompt-stdin, or --resume <run-id>');
  }

  if (values.prompt !== undefined || values['prompt-stdin'] || values.resume !== undefined) {
    const approval = values.approval as string | undefined;
    const browser = values.browser as string | undefined;
    const output = values.output as string | undefined;
    if (approval !== undefined && !['allow', 'ask', 'deny', 'auto'].includes(approval)) {
      fail('--approval must be allow, ask, deny, or auto');
    }
    if (browser !== undefined && !['off', 'headless', 'headed'].includes(browser)) {
      fail('--browser must be off, headless, or headed');
    }
    if (output !== undefined && !['human', 'jsonl', 'final'].includes(output)) {
      fail('--output must be human, jsonl, or final');
    }
    if (output !== undefined && (values.json || values['json-legacy'])) {
      fail('--output cannot be combined with --json or --json-legacy');
    }
    let timeoutMs: number | undefined;
    if (values.timeout !== undefined) {
      const seconds = Number(values.timeout);
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 604_800) {
        fail('--timeout must be a positive number of seconds no greater than 604800');
      }
      timeoutMs = Math.max(1, Math.ceil(seconds * 1_000));
    }
    const gitDiffMode = (values['git-diff-mode'] ?? 'both') as string;
    if (!['working', 'staged', 'both'].includes(gitDiffMode)) {
      fail('--git-diff-mode must be working, staged, or both');
    }
    const signalController = new AbortController();
    const onSigint = (): void => signalController.abort('SIGINT');
    const onSigterm = (): void => signalController.abort('SIGTERM');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    try {
      process.exitCode = await runHeadless({
        server,
        prompt: values.prompt as string,
        promptStdin: values['prompt-stdin'] as boolean,
        model: values.model as string | undefined,
        effort: values.effort as string | undefined,
        graph: values.graph as string | undefined,
        resume: values.resume as string | undefined,
        queue: values.queue as boolean,
        wait: values.wait as boolean,
        node: values.node as string | undefined,
        project:
          (values.project as string | undefined) ??
          (values.resume === undefined && values.cwd === undefined ? loadProjectId() : undefined),
        cwd: values.cwd as string | undefined,
        json: values.json as boolean,
        jsonLegacy: values['json-legacy'] as boolean,
        output: output as 'human' | 'jsonl' | 'final' | undefined,
        laneTags: values['lane-tags'] as boolean,
        timeoutMs,
        signal: signalController.signal,
        approval: approval as 'allow' | 'ask' | 'deny' | 'auto' | undefined,
        browser: browser as 'off' | 'headless' | 'headed' | undefined,
        mcp: values.mcp as 'enabled' | 'none' | undefined,
        mcpServers: values['mcp-server'] as string[] | undefined,
        plugins: values.plugins as 'enabled' | 'none' | undefined,
        pluginIds: values.plugin as string[] | undefined,
        commandId: values['command-id'] as string | undefined,
        skills: values.skill as string[] | undefined,
        commands: values.command as string[] | undefined,
        skillArgs: values['skill-arg'] as string[] | undefined,
        commandArgs: values['command-arg'] as string[] | undefined,
        implicitSkills: values['implicit-skills'] as 'allow' | 'deny' | undefined,
        files: values.file as string[] | undefined,
        folders: values.folder as string[] | undefined,
        uploads: values.upload as string[] | undefined,
        images: values.image as string[] | undefined,
        gitDiffs: values['git-diff'] as string[] | undefined,
        gitDiffMode: gitDiffMode as 'working' | 'staged' | 'both',
        taskRefs: values['task-ref'] as string[] | undefined,
        eventRefs: values['event-ref'] as string[] | undefined,
      });
    } catch (err) {
      failError(err);
    } finally {
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
    }
    return;
  }

  if (!process.stdout.isTTY) {
    fail('interactive TUI needs a TTY — use -p "<prompt>" for headless runs (see --help)');
  }

  const { App } = await import('./tui/App.js');
  render(React.createElement(App, { server }));
}

void main();
