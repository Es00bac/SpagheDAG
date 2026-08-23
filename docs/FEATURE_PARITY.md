# SpagheDAG feature parity baseline

Audit date: **2026-08-22**

This document answers a deliberately strict question: if Codex, Claude Code,
Kimi Code, and ZCode all provide a capability—or most of the applicable
products provide it—what must SpagheDAG provide to be a credible unified coding
agent harness?

The graph router, adaptive model selection, model experiments, and durable
capability memory are SpagheDAG's differentiators. They do not replace the
ordinary coding-harness contract. A user should be able to move between the
web workbench, interactive terminal UI, and headless CLI without giving up the
files, terminal, browser, Git, session, permission, and recovery workflows they
would have in a first-party harness.

## Method and decision rule

Only current first-party documentation was used for competitor claims. The
SpagheDAG assessment is based on executable source in this repository, not on
README claims.

- **Consensus requirement:** a capability supported by at least three of the
  four products is mandatory parity.
- **Surface-adjusted requirement:** for a surface that a product does not
  ship, that product is excluded from the denominator. Codex, Claude Code, and
  Kimi Code all ship interactive terminal and headless modes, so support in at
  least two of those three makes the capability a TUI/CLI requirement. ZCode
  currently documents a desktop workbench rather than a standalone TUI or
  headless agent, so `N/A` is not counted against it.
- **Engine plus surface:** backend support alone does not make a feature
  complete. A first-class web capability needs an operator-quality web
  workflow; a TUI capability needs an operator-quality terminal workflow; and
  a headless capability needs a stable, scriptable contract.
- **Delegation is not integration:** a vendor ACP adapter may happen to read
  its own instruction, skill, MCP, or session configuration. That is marked
  partial until SpagheDAG exposes and preserves the capability consistently
  across providers and surfaces.
- **Quality bar:** `Full` means a usable end-to-end workflow, not merely an API
  route, an event type, or a text box.

### Translation boundary

The baseline below contains **49** consensus or majority feature families.
Forty-one translate directly into ordinary product capabilities: projects,
files, models, permissions, instructions, context, Git, task history, browser,
terminal, Skills, MCP, hooks, TUI, headless, and API workflows.

Eight still belong in SpagheDAG, but require Wiffletree-native semantics rather
than a one-for-one harness clone:

1. checkpoint/rewind becomes separate conversation forks and file
   checkpoints, with no fabricated combined undo;
2. background work becomes a durable Task or Occurrence with explicit status
   and notification identity;
3. schedules become host-owned Automation definitions and deterministic
   Occurrences, not delegated provider cron;
4. subagents become reusable profiles mounted on visible lanes and explicit
   Fan-out or future spawn/join topology;
5. cross-session side conversations become durable task forks and explicit
   handoff;
6. worktree isolation is an explicit fail-closed workspace capability, not a
   hidden profile option;
7. parallel isolated tasks are visible branches or separately identified
   Tasks, never an opaque provider team; and
8. remote/cloud continuation means reconnecting to an authoritative durable
   host task, with provider-native cloud execution treated as an optional
   adapter.

None of the shared 49 is simply discarded. What does *not* need translation is
vendor-specific machinery outside that shared contract: provider tool-name and
permission dialects, opaque automatic delegation, provider schedulers as the
source of truth, hot-reloaded task configuration, and any claim that a killed
PTY or browser tab was restored. Those may remain adapter-specific or
unsupported unless SpagheDAG can expose a stronger truthful contract.

Legend:

| Mark | Meaning |
|---|---|
| **F** | Full, first-party documented or locally complete end to end |
| **P** | Partial, narrower than the shared workflow or missing an important surface |
| **M** | Missing as a first-class capability |
| **N/A** | Product does not offer the applicable surface |

## Official source set

The source set is intentionally compact but covers the relevant product
surfaces and links onward to their detailed references.

### OpenAI Codex

- [Codex CLI](https://learn.chatgpt.com/docs/codex/cli)
- [Codex app](https://learn.chatgpt.com/docs/app)
- [Integrated terminal](https://learn.chatgpt.com/docs/integrated-terminal)
- [Browser](https://learn.chatgpt.com/docs/browser)
- [Non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode)
- [Git worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees)
- [Customization overview](https://learn.chatgpt.com/docs/customization/overview)
- [Project instructions (`AGENTS.md`)](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- [Skills](https://learn.chatgpt.com/docs/build-skills)
- [Deprecated custom prompts](https://learn.chatgpt.com/docs/custom-prompts)
- [Scheduled tasks](https://learn.chatgpt.com/docs/automations?surface=app)

### Anthropic Claude Code and Desktop

- [Manage sessions](https://code.claude.com/docs/en/sessions)
- [Checkpointing](https://code.claude.com/docs/en/checkpointing)
- [CLI reference](https://code.claude.com/docs/en/cli-reference)
- [Interactive mode](https://code.claude.com/docs/en/interactive-mode)
- [Agent view](https://code.claude.com/docs/en/agent-view)
- [Desktop application](https://code.claude.com/docs/en/desktop)
- [Features overview](https://code.claude.com/docs/en/features-overview)
- [Skills and legacy slash commands](https://code.claude.com/docs/en/slash-commands)
- [Scheduled tasks](https://code.claude.com/docs/en/scheduled-tasks)

### Moonshot Kimi Code

- [Sessions and context](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/sessions.html)
- [Interaction and input](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/interaction.html)
- [`kimi` command](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command.html)
- [Local server and API](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/server.html)
- [Built-in tools](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/tools.html)
- [Slash commands](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/slash-commands.html)
- [Agents and sub-agents](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/agents.html)
- [Skills](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/skills.html)
- [Goals](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/goals.html)
- [Plugins](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/plugins.html)
- [MCP](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/mcp.html)
- [Hooks](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/hooks.html)
- [Configuration files](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/config-files.html)
- [WebBridge](https://www.kimi.com/en/help/kimi-webbridge/kimi-webbridge-introduction)

### Zhipu ZCode

- [ZCode Agent](https://zcode.z.ai/en/docs/agents)
- [Goal Mode](https://zcode.z.ai/en/docs/goal)
- [Browser Automation](https://zcode.z.ai/en/docs/browser-use)
- [Task and File Management](https://zcode.z.ai/en/docs/task-management)
- [Edit History](https://zcode.z.ai/en/docs/edit-history)
- [Memory](https://zcode.z.ai/en/docs/memory)
- [Automations](https://zcode.z.ai/en/docs/automations)
- [Remote Development](https://zcode.z.ai/en/docs/remote-development)
- [Subagents](https://zcode.z.ai/en/docs/subagents)
- [Plugins](https://zcode.z.ai/en/docs/plugin)
- [Hooks](https://zcode.z.ai/en/docs/hooks)
- [MCP services](https://zcode.z.ai/en/docs/mcp-services)
- [Skills](https://zcode.z.ai/en/docs/skill)
- [Commands](https://zcode.z.ai/en/docs/commands)

## Competitor baseline

These marks describe whether the product family provides the capability in an
applicable first-party surface. They do not imply identical implementation.

### Core agent and workspace

| Capability | Codex | Claude | Kimi | ZCode | Parity rule |
|---|:---:|:---:|:---:|:---:|---|
| Project/repository-scoped task workspace | F | F | F | F | Mandatory |
| Read, search, edit files and run commands | F | F | F | F | Mandatory |
| Select model and task-appropriate reasoning effort | F | F | F | F | Mandatory |
| Plan/read-only/manual/full-auto permission modes | F | F | F | F | Mandatory |
| Live reasoning, plan, tool, command, diff, and usage visibility | F | F | F | F | Mandatory |
| `@` file/folder references and attachments or media input | F | F | F | F | Mandatory |
| Persistent project/user instructions | F | F | F | F | Mandatory |
| Git status, diff, and change-review workflow | F | F | P | F | Mandatory |
| IDE or desktop development integration | F | F | F | F | Mandatory |

Kimi documents exact supported and default effort levels in its model
configuration. It remains marked partial for Git review because its
documented terminal/web workflow is less complete than the dedicated visual
review workbenches in Codex, Claude Desktop, and ZCode. Those differences do
not weaken the parity rule: the majority behavior is clear.

### Sessions, long-running work, and safety

| Capability | Codex | Claude | Kimi | ZCode | Parity rule |
|---|:---:|:---:|:---:|:---:|---|
| Continuously persisted sessions and transcript replay | F | F | F | F | Mandatory |
| Resume after exit or interruption | F | F | F | F | Mandatory |
| Search/select, rename, fork, and export or otherwise manage sessions | F | F | F | P | Mandatory |
| Context usage visibility and automatic/manual compaction | F | F | F | F | Mandatory |
| Checkpoint, rewind, undo, or reset conversation/file state safely | P | F | P | F | Mandatory workflow; implementations vary |
| Long-horizon objective with progress and evidence-based completion | F | F | F | F | Mandatory |
| Stop, pause, and resume without losing durable progress | F | F | F | F | Mandatory |
| Background work plus operator notification/status | F | F | F | F | Mandatory |
| Scheduled or recurring work | F | F | F | F | Mandatory |

Claude's official checkpointing contract is the clearest reference quality
bar: it persists checkpoints with a session and separates restoring code,
conversation, or both. ZCode's Goal Mode is the clearest long-horizon quality
bar: a durable objective, distinct verification after every round, visible
iteration state, pause/resume, and a usage budget.

Durable task/session history must not be confused with resurrection of a live
local process. None of the four products documents restoration of the same PTY
or controlled browser tab after a full host/app restart. Claude cleans up
ordinary background Bash on exit (while its separately supervised background
agent sessions are a different resource class), Kimi stops background work by
default and offers only optional keep-alive, and ZCode documents browser-tab
continuity across turns but not across application quit. The portable parity
requirement is therefore durable task/background-work identity, inspectable
history, and truthful `live`/`exited`/`lost` state. Exact process reattachment
or browser-context restoration is a strategic adapter capability, not an
all-four admission requirement.

### Extensibility, memory, and multi-agent work

| Capability | Codex | Claude | Kimi | ZCode | Parity rule |
|---|:---:|:---:|:---:|:---:|---|
| Reusable skills/commands | F | F | F | F | Mandatory |
| MCP integrations | F | F | F | F | Mandatory |
| Plugins and/or lifecycle hooks | F | F | F | F | Mandatory |
| Subagents and parallel independent work | F | F | F | F | Mandatory |
| Automatic project memory beyond the current transcript | F | F | P | F | Mandatory |
| Inspectable/editable durable knowledge | P | P | P | P | Strategic; SpagheDAG already leads |
| Isolated worktree/branch execution for concurrent coding | F | F | P | P | Strategic, not 3/4 consensus |
| Cross-session or side-conversation work | F | F | F | F | Mandatory |

SpagheDAG should preserve its stronger inspectable routing memory. The parity
requirement is to add ordinary instruction, skill, MCP, hook, and session
memory workflows around it—not to collapse those concepts into learned model
scores.

### Browser, desktop workbench, and remote use

| Capability | Codex | Claude | Kimi | ZCode | Parity rule |
|---|:---:|:---:|:---:|:---:|---|
| Web search/fetch for agents | F | F | F | F | Mandatory |
| Agent-controlled interactive browser/computer | F | F | F | F | Mandatory |
| Visible browser panel with manual and agent control | F | F | P | F | Mandatory |
| Integrated files, diff, and terminal workbench | F | F | P | F | Mandatory |
| Parallel isolated tasks/workspaces | F | F | P | P | Strategic |
| Remote/cloud/multi-device continuation | F | F | P | F | Mandatory |
| SSH, WSL, container, or equivalent remote development | P | F | P | F | Majority workflow |

Kimi's optional first-party WebBridge lets the agent control a user's actual
Chrome or Edge session, including logged-in state. It is marked partial only
for the integrated-panel row because the browser remains a separate extension
surface rather than part of the Kimi web workbench. The shared quality bar is
still a visible stateful browser with unambiguous operator takeover.

### Interactive TUI/CLI

ZCode is `N/A` in this table because its documented coding-agent surface is a
desktop workbench. The denominator is therefore Codex, Claude Code, and Kimi
Code CLI.

| Capability | Codex CLI | Claude Code | Kimi CLI | ZCode | Parity rule |
|---|:---:|:---:|:---:|:---:|---|
| Full interactive terminal agent | F | F | F | N/A | Mandatory |
| Session picker plus resume/continue | F | F | F | N/A | Mandatory |
| Rename, fork/branch, compact, clear, export | F | F | F | N/A | Mandatory |
| Model, reasoning, permission, and status controls | F | F | F | N/A | Mandatory |
| Direct shell mode and foreground/background commands | P | F | F | N/A | Mandatory |
| Interrupt current turn without exiting | F | F | F | N/A | Mandatory |
| Queue or steer input while a turn is running | F | F | F | N/A | Mandatory |
| File/path completion and image/media input | F | F | F | N/A | Mandatory |
| Rich, expandable, color-coded tool/reasoning/usage output | F | F | F | N/A | Mandatory |
| External editor and terminal-friendly composition | F | F | F | N/A | Mandatory |

The TUI is not a debugging accessory. It is one of the three primary
SpagheDAG clients and must be able to originate, observe, interrupt, resume,
and hand off the same durable task as the web workbench.

### Headless and machine integration

| Capability | Codex | Claude | Kimi | ZCode | Parity rule |
|---|:---:|:---:|:---:|:---:|---|
| Non-interactive one-shot execution | F | F | F | N/A | Mandatory |
| Structured JSON/JSONL event output | F | F | F | N/A | Mandatory |
| Resume an existing session and send a follow-up | F | F | F | N/A | Mandatory |
| Stable exit status and stdout/stderr separation | F | F | F | N/A | Mandatory |
| Automation controls such as output schema, budgets, or turn limits | P | F | P | N/A | Majority workflow |
| Server, SDK, ACP, or API integration surface | F | F | F | P | Mandatory |

## SpagheDAG implementation audit

### Local evidence map

The principal implementation evidence is:

- Durable runs, events, knowledge, model observations, and native session IDs:
  [`server/src/durableStore.ts`](../server/src/durableStore.ts)
- Graph execution, adaptive routing, fanout, experiments, and continuation:
  [`server/src/engine.ts`](../server/src/engine.ts)
- ACP sessions, approvals, streamed tool events, browser injection, and
  task-frozen managed MCP dispatch:
  [`server/src/acp/runtime.ts`](../server/src/acp/runtime.ts)
- Durable MCP registry, catalog freezing, selection, and runtime validation:
  [`server/src/mcpRegistry.ts`](../server/src/mcpRegistry.ts),
  [`web/src/components/McpWorkbench.tsx`](../web/src/components/McpWorkbench.tsx),
  and [`cli/src/mcp.ts`](../cli/src/mcp.ts)
- Workspace file/Git APIs, PTY terminal, and operator browser:
  [`server/src/workspaceTools.ts`](../server/src/workspaceTools.ts),
  [`server/src/terminalManager.ts`](../server/src/terminalManager.ts), and
  [`server/src/browserManager.ts`](../server/src/browserManager.ts)
- Web task transcript and operator workbench:
  [`web/src/components/RunConsole.tsx`](../web/src/components/RunConsole.tsx)
  and [`web/src/components/OperatorDock.tsx`](../web/src/components/OperatorDock.tsx)
- Durable context resolution and its web composer/evidence views:
  [`server/src/taskReferences.ts`](../server/src/taskReferences.ts),
  [`web/src/components/ReferenceComposer.tsx`](../web/src/components/ReferenceComposer.tsx),
  and [`web/src/components/ReferenceEvidence.tsx`](../web/src/components/ReferenceEvidence.tsx)
- Frozen instruction resolution, dispatch, and cross-surface provenance:
  [`server/src/instructions.ts`](../server/src/instructions.ts),
  [`web/src/components/InstructionEvidence.tsx`](../web/src/components/InstructionEvidence.tsx),
  and [`cli/src/instructions.ts`](../cli/src/instructions.ts)
- Visual language and memory UI:
  [`web/src/components/GraphEditor.tsx`](../web/src/components/GraphEditor.tsx)
  and [`web/src/components/KnowledgeBase.tsx`](../web/src/components/KnowledgeBase.tsx)
- Interactive terminal client:
  [`cli/src/tui/App.tsx`](../cli/src/tui/App.tsx)
- Headless client and stream transport:
  [`cli/src/headless.ts`](../cli/src/headless.ts),
  [`cli/src/references.ts`](../cli/src/references.ts),
  [`cli/src/index.ts`](../cli/src/index.ts), and
  [`cli/src/runStream.ts`](../cli/src/runStream.ts)

### Orchestration and model routing

| Capability | Engine | Web | TUI | Headless | Finding |
|---|:---:|:---:|:---:|:---:|---|
| Four-provider subscription-preserving ACP execution | F | F | F | F | Core provider integration exists |
| Per-provider model and reasoning catalog | F | F | P | P | Web exposes the full graph catalog. The TUI has searchable model and effort pickers derived from each exact model profile, shows provider readiness without hiding unconfigured models, and leaves typed `/model` values warning-only. Headless validates explicit effort exactly but lacks a catalog-listing command |
| Typed visual routing language with conditionals | F | F | P | P | TUI/headless can select graphs but cannot author or inspect them deeply |
| Adaptive model/effort selection against task and live quota | F | F | F | F | The engine decides identically from every client; web and TUI expose adaptive decisions and reasoning effort |
| Explain model, effort, alternatives, and selection rationale | F | F | F | P | Web Memory/timeline and TUI adaptive-decision rendering expose the rationale; raw headless consumers must project the events |
| Selective side-by-side experiments and independent judge | F | F | F | F | Executes from any client; TUI comparison/judge events use the shared semantic palette |
| Parallel subwork, dependency plan, verification/revision waves | F | F | P | F | Engine capability is materially ahead of surface controls |
| Provider failover and durable cooldown scheduling | F | F | F | F | Implemented and visible, though only web exposes a rich scheduler view |
| Templates/presets for distinct workflows | F | F | P | P | TUI/headless select them; web authors and explains them |

### Projects, tasks, sessions, and recovery

| Capability | Engine | Web | TUI | Headless | Finding |
|---|:---:|:---:|:---:|:---:|---|
| Explicit project registry and safe workspace chooser | P | P | P | P | A durable trusted-project registry, canonical immutable task binding, web chooser, searchable TUI project picker, and headless `--project` exist; project editing, enforced worktree isolation, and broader project-scoped capability leases remain incomplete |
| Task history | F | F | P | F | Web provides server-side search, grouping, titles, pin/archive state, and lifecycle actions. TUI provides the same state plus a searchable task picker, but still lacks transcript-rich preview; headless supports search and project/archive filters |
| Durable transcript/event replay | F | F | F | F | SQLite/WAL and validated v1 sequence replay now span all clients |
| Native ACP follow-up on the same vendor session | F | F | F | F | Fixed and adaptive synthetic sessions are supported; live post-restart continuations were verified against GLM with exact continued node identity |
| Reconnect and catch up after client disconnect | F | F | F | F | Web, TUI, and headless clients use durable v1 `afterSeq` replay with identity/parent validation, gap detection, and deduplication |
| Exact graph checkpoint/resume after server crash | P | P | P | P | Verified language-v2 linear `input | merge | output` worklists recover without repeating completed nodes and are actionable in web/TUI/CLI; legacy Merge is reserved for proven Fanout convergence, and every model/adaptive/fanout/approval/effect path still fails closed |
| Resume/search/select session | P | F | P | P | TUI `/resume` retains the selected task after replay and completion, and plain prompts continue its newest usable ACP session; `/new` is the explicit fresh boundary. Searchable task selection exists, but transcript-rich terminal preview remains incomplete |
| Fork/branch, rename, archive, pin, group, export | P | P | P | P | Rename, pin, project grouping, archive/restore, export, and exact-boundary task fork span REST, web, TUI, and CLI. Fork creates a detached isolated Git worktree, carries explicitly selected goals and frozen context, and never mutates the parent; arbitrary historical boundaries, shared writable forks, and a general branch/worktree manager remain unavailable |
| Durable long-horizon goal with pause/resume/budget | F | F | F | F | One host-owned active goal can carry turn/token/elapsed budgets, evidence, verification, and pause/block/complete/cancel state across turns and restart. Pausing a goal does not pause operator FIFO, and automatic goal-driven continuation is explicitly unsupported |
| Scheduled/recurring tasks and notifications | P | P | P | P | A host-owned local scheduler now provides immutable one-shot/cron definitions, deterministic occurrences, IANA/DST preview, bounded misfire and overlap handling, task linkage, durable history, restart recovery, exact-replay controls, and an in-app inbox across every client. It remains partial because the server must stay running, unattended writes and approvals are denied, isolated-worktree capacity is bounded without cleanup, and provider-native/cloud scheduling plus external notification delivery are unavailable |

The project/workspace gap is a safety issue, not merely organization polish.
A task should never silently inherit SpagheDAG's own source directory because
the operator intended to work elsewhere. The selected project root, branch,
isolation mode, and graph must be durable task identity and remain visible in
every surface.

### Coding workbench

| Capability | Engine | Web | TUI | Headless | Finding |
|---|:---:|:---:|:---:|:---:|---|
| Agent file read/search/edit tools | F | F | F | F | Delegated through ACP adapters and host brokerage |
| Operator file tree and source/image viewer | P | P | M | M | Web viewer is useful but read-only and lacks symbol/search/editor workflow |
| Full PTY terminal | F | F | P | M | Web xterm and server PTY APIs exist. TUI provides foreground and detached PTYs, attach/detach/output/kill/label controls, xterm-compatible screen projection, serialized bounded writes, and independent monotonic polling. Color-faithful cell rendering, server-global inventory, richer job control, and restart restoration remain incomplete |
| Terminal input ordering and stale-response safety | F | F | F | N/A | Web and TUI serialize writes per terminal generation/session, impose hard request deadlines, never retry ambiguous input, block later writes after uncertainty, keep one cursor-bound poll per session, and reject stale generation, session, cursor, and reset responses |
| Git status, review, and bounded mutations | P | P | M | P | Task-bound server/web flows now cover staged/working/untracked state, unified and conservative side-by-side visual diff, stage/unstage, immutable discard preview, commit, attribution events, and durable receipts; branch/worktree selection, inline review comments, and terminal mutation adapters remain |
| Agent-visible diff/tool cards | F | F | P | F | TUI now summarizes and expands complete tool/diff events through `/event`, but lacks interactive ANSI diff cards |
| Agent-controlled Playwright browser | P | F | P | P | Graph nodes and the headless flag can request the built-in MCP browser. Claude is verified end-to-end after replacing MCP-disabling safe mode with session-scoped `settingSources: []`. Current Kimi ACP v2 accepts some MCP-shaped input without materializing client-supplied tools, so SpagheDAG now reports all client-MCP transports unsupported and rejects before `session/new`. The operator browser is unaffected; adapter-qualified agent control remains partial, and TUI has no browser-control workflow |
| Visible operator browser with tabs and element context | F | F | N/A | N/A | Web implementation is substantial and meets the local-workbench need |
| Browser and terminal process continuity across server restart | M | M | M | M | Browser and PTY processes remain server-process-local. TUI bookmarks preserve private identity metadata only and explicitly surface missing server sessions as stale. The web workbench now also turns exact missing-session/server-loss results into task/project-scoped read-only stale evidence, disables interaction, timestamps and watermarks retained browser captures, and starts replacements under a new identity rather than calling them resumed. Exact same-process restoration is strategic rather than competitor parity (0/4 document it); any future reattach must prove the surviving process/context, while recreation must use a new generation and disclose losses |
| Worktree isolation and handoff | P | P | P | P | Fanout and exact-boundary task fork can create detached isolated worktrees for clean Git repos. A general per-task worktree lifecycle, branch manager, apply/merge/cleanup UI, and shared/local handoff remain missing |
| Checkpoint/rewind/undo of conversation and files | P | P | P | P | Conversation checkpoints are explicit isolated forks, while layered file checkpoints use separate restore previews. The UI and clients distinguish them and refuse combined rewind; terminal Git/checkpoint mutation adapters remain missing |
| File/folder references, attachments, images/video | P | P | P | P | Durable typed file/folder/upload/diff/task-event snapshots, capability-negotiated ACP image/audio, bounded fallback, audit events, and metadata export work across clients; selected ranges/browser elements/video extraction and retention remain |

### Memory, customization, and extension

| Capability | Engine | Web | TUI | Headless | Finding |
|---|:---:|:---:|:---:|:---:|---|
| Contextual model-outcome learning | F | F | M | P | This is a genuine differentiator. A stable learning-project key now survives fanout worktrees, task forks, reopen, and export while physical worktree roots still classify project areas; non-web clients still cannot inspect or correct the evidence well |
| Durable notes, addenda, tallies, links, search, pin/archive | F | F | M | M | Strong web knowledge base; absent from terminal surfaces |
| Project/user instruction discovery and delivery | F | F | F | F | User, root, and nested instructions now resolve with bounded symlink-safe precedence, freeze on the task, prefix every fixed/adaptive/continued provider dispatch, emit hashed delivery evidence, and remain inspectable in every client |
| Skills and reusable commands | P | P | P | P | A frozen provider-neutral catalog, stable-ID selection, source-format argument adapters, web/TUI/headless staging, graph mounts, content-addressed bundles, and durable per-provider evidence are implemented. Claude ACP now excludes ambient filesystem settings with session-scoped `settingSources: []` without disabling task-frozen MCP; remaining parity gaps are mid-turn model-driven loading, refresh/rebind, enforced imported tool policy, plugin-component discovery breadth, controlled ambient behavior for the other ACP adapters, and native secure capture on hosts without `/proc/self/fd` or `/dev/fd` |
| General MCP configuration | P | P | P | P | User/project STDIO, HTTP, and SSE registry entries, environment-reference credentials, stable-ID CAS mutations, admission-time catalog freezing, explicit/enabled/none selection, per-node narrowing, fork/context provenance, and phased adapter evidence work across web, TUI, and headless. OAuth, live health/tool inventory, enforced host tool policy, and portable adapter-owned network controls remain unavailable |
| Plugins and lifecycle hooks | P | P | P | P | Local Codex/Claude/Kimi/ZCode/native bundles have bounded inert inspection, immutable revisions, exact CAS/replay, all-client management, digest-bound task selection, and install-normalized/admission-reverified Skill, command, MCP, and portable Agent Profile normalization through the existing frozen catalogs. A fresh task also freezes trusted executable hooks and exposes their exact plan, per-path coverage, durable activation/run/decision evidence, and task-stop-only required uncertainty across web, TUI, and headless. Supported host prompt, permission, ACP file/terminal, stop, and subagent boundaries execute through a no-replay-after-dispatch journal; provider-native tools are observation-only. Managed-MCP and compaction hooks, Windows execution, automation hooks, unsupported imported authority fields, and hot reload remain explicit |
| User-defined subagents with model/tool/instruction profiles | P | P | P | P | Immutable user/project profiles and normalized portable plugin profiles now mount exact revisions on one visible Model or Review lane across all clients. Binding, continuation, result, and requirement evidence is durable, and parallelism stays visible in bounded Fan-out. Durable child Tasks/transcripts, profile-owned background work, nesting, automatic delegation, and portable tool-policy enforcement remain unavailable |
| Context status and compaction controls | P | P | P | P | `/context` and immutable revision inspection plus manual, quiescent `/compact` are available in web, TUI, and headless clients. Compaction structurally verifies source/summary hashes, preserves the transcript, and starts a fresh controlled replay; automatic/native compaction and semantic verification remain unavailable |

### TUI/CLI and headless audit

| Capability | Engine | Web | TUI | Headless | Finding |
|---|:---:|:---:|:---:|:---:|---|
| Start direct-model or graph task | F | F | F | F | Present |
| Choose model and reasoning effort | F | F | F | F | TUI searchable model/effort pickers use exact advertised per-model reasoning levels and show provider readiness; typed `/model` remains warning-only. Headless rejects unadvertised exact-model effort before dispatch |
| Choose permissions/mode per task | F | P | F | P | TUI provides a searchable permission picker and `/permission` for the next fresh direct-model task while clearly retaining a selected continuation's recorded policy; headless `ask` has no interactive approval loop |
| Rich color-coded stage/tool/reasoning display | F | F | P | P | TUI preserves and color-codes all normalized stages with command-based expansion; it still lacks richer disclosure widgets |
| Interrupt exact current turn without exiting | F | F | F | F | Command-v1 `turn.interrupt` targets one durable active `turnId`; the receipt records acceptance, provider/session cancellation is capability-labeled, and only the matching `turn-end` proves settlement. Queue state survives |
| Queue a follow-up while a turn is running | F | F | F | F | Durable immutable FIFO items freeze their exact node, prompt, references, and extensions. Web keeps the composer enabled; TUI Enter defaults to enqueue; headless can return the receipt or wait for its own queueItem/turn identity. Pause gates future admission only |
| Steer the same in-flight turn | P | F | F | F | Durable command-v1 steering targets one authoritative live `turnId` + `nodeId`, reserves the task revision before adapter bytes, and records only prompt hash/byte evidence. Web, TUI, and headless clients preserve exact ambiguous-command locks and never fall back to enqueue. Immediate injection is intentionally limited to the pinned stock Claude ACP adapter whose advertised `promptRequired` contract is audited fail-closed; Codex, Kimi, GLM, command overrides, and unadvertised adapters remain unsupported |
| Direct shell mode/background command controls | F | F | P | N/A | TUI exposes `!`, `!&`, and `/shell` for foreground and detached server PTYs with attach, detach, output, kill, and labeling; server-global inventory and richer job-control UX remain incomplete |
| Session picker, search, preview, rename, fork, compact, export | P | P | P | P | Web and terminal surfaces search, select, rename, pin, archive/restore, fork, manually compact, and export tasks. TUI has a searchable picker and durable selected-task continuity; transcript-rich terminal preview and broad branch management remain absent |
| `@` path completion and media paste | N/A | F | P | P | Web has keyboard/ARIA `@` search plus drop/paste; TUI has root-safe `/attach` Tab completion and headless has repeatable typed flags, but terminal clients do not yet have an inline `@` composer |
| External editor and multiline composition | N/A | F | F | P | TUI has a multiline composer and direct shell-free `$VISUAL`/`$EDITOR` handoff with immutable workspace cwd, raw-mode restoration, cleanup, and draft retention after dispatch failure |
| Attach/reconnect to an already-running task | F | F | F | F | Replay cursors, reconnect backoff, and duplicate suppression are tested; verified linear scheduler tasks can also recover after server restart |
| Versioned JSONL event stream | F | F | F | F | Server, web, TUI, and headless use `spaghedag.task-events` v1 with durable event/task/turn/parent IDs, schema tags, gap rejection, and unknown-event preservation |
| Resume native session from headless mode | F | F | F | F | Explicit-node and newest-session selection are tested; real fixed and adaptive GLM continuations succeeded after a server restart |
| Stdin prompt, final-output-only, JSON schema, max turns/time/budget | P | N/A | N/A | P | Explicit UTF-8 stdin, human/JSONL/final output, and a hard wall timeout are shipped; schema-constrained output, token budgets, and max-turn policy are explicitly rejected before dispatch |
| Stable documented exit codes for interruption/approval/timeout | F | N/A | N/A | F | Success, invalid input, revision conflict, approval pending, recoverable interruption, timeout, provider limit, task failure, transport failure, SIGINT, and SIGTERM have stable codes; stdout remains payload-only |

### Verified foundation delivered in this change set

This audit also drove a concrete first foundation pass. These items are
implemented and release-verified, but do not by themselves close the broader
P0 acceptance criteria below:

- Provider-neutral persistent instructions now have their own durable v1
  contract rather than leaking through vendor adapters. User, project, and
  subtree sources resolve in deterministic precedence under strict file/scan
  limits, freeze on task admission, and retain full hashes, warnings, safe
  paths, scope, and content. Fixed, adaptive, and continued ACP or one-shot
  model turns receive the same explicit stack and append a color-coded
  `instruction-delivery` event. Web, TUI, and headless clients inspect the
  exact snapshot and distinguish a genuinely empty new stack from a legacy
  task with no provable snapshot.
- Provider-neutral Skills and saved commands now share a durable
  `spaghedag.extensions` v1 catalog. Native and bounded vendor-compatibility
  sources resolve to stable IDs without silently shadowing duplicate names;
  selected bytes freeze in content-addressed storage and remain usable after
  source mutation or restart. Web `@`/slash staging, the Skills & Commands
  workbench, TUI pickers/inspection, headless flags, graph-node mounts, and
  fixed/adaptive/continued provider delivery use the same canonical IDs and
  emit teal catalog/invocation evidence. Compatibility gaps, budget omissions,
  untrusted sources, unenforced tool metadata, and uncontrolled vendor ambient
  behavior remain explicit instead of being called full native parity.
- General MCP configuration now shares a durable
  `spaghedag.mcp-catalog`/`spaghedag.mcp-commands` v1 boundary. User- and
  project-scoped STDIO, HTTP, and SSE entries use stable IDs and revision CAS;
  credentials remain host-environment references; task admission freezes the
  exact selected catalog; model-like graph nodes may only narrow it; and web,
  TUI, and headless clients inspect the same snapshot and phased
  `mcp-session-configuration` evidence. An isolated live acceptance run proved
  adapter acceptance and that deleting the live registry entry does not alter
  the task-frozen snapshot. Readiness remains static/configuration-only:
  OAuth, live tool/health discovery, and host-enforced provider tool policy are
  not claimed.
- A durable trusted-project registry stores canonical immutable roots, Git
  metadata, display metadata, default graph, trust, archive/pin state, and an
  isolation preference. New web tasks bind to a project ID; the web Files,
  Git, and Terminal tools refuse to inherit the server's source directory when
  no project is selected.
- Web project selection and registration, responsive task/project navigation,
  CLI `project list|add|use`, headless `--project`, and TUI `/projects` and
  searchable project picker all target the same server registry. A selected
  TUI task retains its immutable recorded cwd, while `/project` and `/cwd`
  configure only the next fresh task and `/new` provides the explicit fresh
  boundary. Explicit ad-hoc `cwd` remains available for ordinary CLI workflows.
- The additive v1 task-event endpoint uses durable 1-based sequence, event,
  turn, and parent identities and subscribes before snapshot replay, removing
  the backlog/live race. Web, TUI, and headless clients validate the envelope,
  reconnect from `afterSeq`, reject gaps, suppress replay duplicates, and
  preserve unknown event names. `--json-legacy` alone keeps the raw stream
  available during migration.
- Headless `--resume` can attach without a new prompt or continue a fixed or
  adaptive native session. TUI resume/continue uses the same transport, and
  selection survives replay and turn completion so a plain prompt continues
  the newest usable session. Its active-turn `Ctrl-C` stops the run before
  exiting.
- Graceful server shutdown settles active provider processes before closing
  storage, preventing an old child from overwriting new-process state. Startup
  evaluates every unfinished graph against the strict recovery boundary.
- Provider-wide quota/rate exhaustion is now distinguished from a local turn
  token/context limit and from assistant prose that merely discusses limits.
  This prevents false provider cooldowns and lost model capacity.
- A shared task lifecycle now spans REST, web, TUI, and CLI: bounded durable
  titles, server-side search, pinned-first ordering, project grouping,
  archive/restore, and a versioned full-transcript export. Active-task archive
  is rejected, exports refuse accidental overwrite in the CLI, and lifecycle
  state survives a process restart. Exact-boundary isolated fork and manual
  hash-verified fresh-replay compaction are now separate durable semantics;
  neither is presented as file rollback or transcript deletion.
- Mutating task operations now share `spaghedag.task-commands` v1 across the
  server, web, CLI, and TUI. Durable server claims make exact command-ID replay
  idempotent; optimistic task revisions expose conflicts; local outboxes make
  ambiguous delivery visible and deliberately avoid automatic retry. A
  read-only receipt endpoint supports explicit reconciliation.
- Every execution/continuation records an immutable graph generation and hashed
  checkpoints. Linear pure graphs also persist an atomic worklist and verified
  restorable frontier. Brokered ACP file writes and mutating
  terminal starts have deterministic effect records and append-only
  transitions; dispatched ambiguity survives task termination as
  `needs_operator`. Web Runtime Audit and `Recover task`, CLI `task recover`,
  and TUI `/recover` share the revision-checked command. Broader graph recovery
  remains incomplete.
- Task start and continuation now share durable typed context descriptors.
  Root-safe file/folder/diff snapshots, idempotent uploads, prior/current-task
  event snapshots, ACP media capability negotiation, bounded legacy fallback,
  metadata-only ledgers, and per-model preparation events are implemented.
  Web provides `@`, drop/paste, and workbench actions; TUI provides staged
  `/attach` commands and safe Tab completion; headless provides repeatable
  reference flags.
- Reusable Agent Profiles now have an immutable native user/project registry,
  portable read-only plugin normalization, exact historical revision pins,
  reachable-only task admission, frozen requirement evidence, and the same
  management/inspection contract in web, TUI, and headless clients. A profile
  configures exactly one visible Model or Review lane; its instruction prefix,
  effective provider session, and actual routed result are hash-bound before
  graph routing. Fan-out now requires an explicit concurrency bound and
  settlement policy, and requested Git-worktree isolation fails closed. See
  [`AGENT_PROFILES_V1.md`](./AGENT_PROFILES_V1.md).
- [`RUNTIME_KERNEL_V1.md`](./RUNTIME_KERNEL_V1.md) defines the target Project,
  Task, Turn, Effect, event-envelope, command-idempotency, recovery, fork,
  rewind, and compaction contracts. Command-v1, the persistent task control
  plane, exact-boundary isolated fork, host-bound goals, and manual context
  revisions now implement a substantial subset; the document still describes
  broader recovery and control invariants that are not all shipped.

## Release priorities and acceptance criteria

### P0: required before calling SpagheDAG a unified harness

1. **Safe projects and workspaces**

   - Create a durable project entity with canonical root, display name, trust
     state, default graph, Git repository/branch, and optional isolation policy.
   - Add recent/searchable project pickers in web and TUI plus `project list`,
     `project add`, and `--project` in CLI.
   - Bind every task immutably to a project/root at creation; show the full
     path before send and throughout execution.
   - Reject a missing, moved, or untrusted root instead of silently falling
     back to the server process directory.
   - Acceptance test: launch SpagheDAG from its own repository, select another
     project, start and resume from all surfaces, and prove no read/write/tool
     action resolves against the harness repository.

2. **Crash-safe graph recovery**

   - Persist the graph program counter, completed node/edge set, branch/join
     state, pending approval, native session binding, and idempotency boundary
     after every durable transition.
   - On restart, expose `recoverable`, not merely `interrupted`; require an
     explicit operator resume where replaying a side effect could be unsafe.
   - Acceptance test: kill the server during a fixed model node, adaptive
     subtask, fanout, approval, and merge. Restart, resume, and prove completed
     side effects are not duplicated and the final event order is monotonic.
   - Delivered foundation: deterministic linear pure graphs persist and verify
     their event/worklist frontier across reopen, and completed node boundaries
     are not repeated. The fixed-model, adaptive, fanout, approval, and effect
     cases remain fail-closed and therefore keep this item partial.

3. **First-class session/task management**

   - Search, preview, rename, pin, group, archive/restore, fork, and export from
     web and TUI; provide equivalent CLI commands and REST contracts.
   - Preserve project, graph, model/effort decisions, permissions, branch,
     goal, transcript, and native sessions through resume/fork according to a
     documented inheritance policy.
   - Acceptance test: begin in headless mode, attach from TUI, continue in web,
     fork at a completed message, rename/archive it, and find both branches
     from a new process.
   - Delivered foundation: search, rename, pin, project grouping,
     archive/restore, export, attach, native continuation, and an isolated fork
     from the latest stable completed turn now share durable server state
     across web, TUI, and CLI. Fork preserves an explicit goal policy and
     frozen configuration/context while excluding queues and provider-session
     state. Remaining P0 work is transcript-rich terminal preview, broader
     historical branch management, and the complete cross-process two-branch
     acceptance test.

4. **TUI feature parity**

   - Add searchable pickers for project, task/session, workflow, model,
     reasoning effort, and permission mode.
   - Render every normalized event with the same semantic color system as its
     graph node and web timeline; allow tool/reasoning/plan expansion.
   - `Ctrl-C`/`Esc` interrupts the active turn first; a second idle exit gesture
     exits. Support queued follow-ups and in-turn steering when the backend can
     accept them.
   - Add `!` shell mode with foreground/background processes, `@` path
     completion, image/attachment input, multiline editing, and `$EDITOR`.
   - Acceptance test: complete a multi-model comparison with an approval,
     background command, browser-enabled node, reconnect, and follow-up using
     only the TUI; no critical state may require the web UI.
   - Delivered foundation: v1 replay/reconnect, full normalized event
     projection, semantic stage colors, `/event` expansion, task recovery,
     active-turn stop, searchable pickers, selected-task continuation,
     foreground/detached shell mode, staged attachments, root-safe attachment
     Tab completion, multiline composition, direct editor handoff, exact-turn
     interrupt, durable FIFO follow-ups, pause/resume/cancel, and task-scoped
     drafts and exact-turn steering are implemented. Inline `@`, richer PTY/job
     controls, first-class Git/diff controls, interactive browser controls, and
     broader verified provider coverage for steering remain.

5. **Stable headless protocol**

   - Support new run, attach, resume, continue, fork, stop, and recover with
     explicit IDs; accept prompt from argument or stdin.
   - Publish a versioned JSONL schema with sequence/run/turn IDs, stable event
     names, replay cursor, final-result envelope, and unknown-event policy.
   - Add text, JSONL, final-only, and schema-constrained result modes; max
     turns, wall time, token/usage budget, and non-interactive approval policy.
   - Define distinct exit codes for success, model/provider limit, approval
     required, interrupted/recoverable, timeout/budget, invalid input, and
     server/transport failure.
   - Acceptance test: disconnect mid-run, reconnect with the last sequence,
     receive every event exactly once, resume after process restart, and parse
     the result without scraping human text.
   - Delivered foundation: new-run, attach, native-session continuation, strict
     linear scheduler recovery, durable queue/interrupt commands with exact
     item/turn-owned waits, and the versioned sequence/turn JSONL stream are
     implemented. Explicit stdin, human/JSONL/final output, hard invocation
     deadlines, stable exit codes, model-profile-validated reasoning effort,
     and bounded signal/stop ownership are also implemented. New-run,
     continue, stop, approval, and lifecycle mutations have durable command
     IDs, receipt lookup, and explicit ambiguous reconciliation.
     Exact-boundary isolated fork and manual context compaction are shipped;
     broader recovery, schema-constrained output, invocation token budgets,
     and max-turn policy remain open.

6. **Shared input/context model**

   - Introduce durable typed references for files, folders, selected code,
     images/video/documents, browser elements, diffs, and prior tasks.
   - Resolve references within the bound project and show exactly what is sent
     to each model, including capability fallbacks.
   - Provide `@`, attachment, and prior-task references consistently in web,
     TUI, and headless JSON input.
   - Delivered foundation: task-start and continuation commands now preserve
     typed requested descriptors in their idempotency hash; the server freezes
     immutable root-safe snapshots, keeps binary bytes in managed storage,
     negotiates ACP image/audio/embedded-context capability, gives legacy
     transports an explicit bounded fallback, exposes metadata-only ledgers,
     and emits per-node pre-dispatch delivery plans. Web supplies `@` search,
     drag/drop, media paste, Files/Diff actions, and a snapshot/delivery ledger;
     TUI supplies `/attach` staging and safe Tab completion; headless supplies
     repeatable typed flags. Selected line ranges, browser elements, video/PDF
     extraction, cross-project leases, and attachment garbage collection remain.

7. **Git review and reversible edits**

   - Add branch/worktree selection, staged/working/untracked views, stage/
     unstage/discard/commit actions, visual side-by-side diff, inline comments
     sent back to the agent, and per-turn changed-file attribution.
   - Add conversation/file checkpoints with explicit restore-conversation,
     restore-files, and restore-both choices. Document exclusions for shell or
     external edits.
   - Delivered foundation: the task-bound server and web workbench expose exact
     staged/working/untracked state, unified and conservative side-by-side
     visual diff, stage/unstage, immutable discard previews, plumbing commits
     that invoke no Git hooks, signing, or editor, per-turn operation events, and layered
     file checkpoints with explicit `project_delta` versus `selected_paths`
     coverage. Command receipts, project-wide mutation leases, safety
     checkpoints, and uncertain effects survive restart. Conversation
     checkpointing is implemented as a new isolated child task at the exact
     stable turn boundary; it never rewrites the parent. Combined restore,
     branch/worktree selection, inline review comments, and TUI/headless Git
     mutation adapters remain; arbitrary external shell edits are not claimed
     reversible.

### P1: complete the professional harness

1. **Finish the unified extension plane:** the provider-neutral instruction
   stack and frozen Skills/saved-command catalog, stable-ID invocation,
   graph-node mounts, bounded bundles, delivery evidence, and all-client
   inspection are delivered. General STDIO/HTTP/SSE MCP registry management,
   task freezing, node narrowing, and all-client inspection are also delivered.
   Plugin-owned Skill, command, and MCP materialization with exact task
   selection is also delivered across server, web, TUI, and headless clients.
   Trusted task-frozen lifecycle hooks now execute at supported host-owned
   boundaries with per-path coverage and durable, secret-safe evidence; raw
   provider tools remain observation-only and managed-MCP/compaction hook
   dispatch remains unsupported. Add OAuth, live tool/health discovery,
   actually enforced tool allowlists, durable child-agent dispatch, plugin
   marketplaces, reload and explicit task refresh,
   mid-turn model-driven Skill loading, and controlled provider-ambient
   behavior. Extend vendor-plugin component breadth without weakening the
   frozen, trust-aware per-dispatch manifest. The provider-neutral lifecycle,
   trust, durability, and acceptance contract is tracked in
   [`PLUGIN_HOOKS_V1.md`](PLUGIN_HOOKS_V1.md).
2. **Deepen reusable agents:** exact immutable Agent Profiles mounted on
   visible Model/Review lanes, all-client registry management, frozen task
   evidence, and bounded fail-closed Fan-out are delivered. Add explicit
   durable child Task/spawn/join topology, parent/child transcript navigation,
   background lifecycle, and portable enforced tool policy without hiding
   execution inside profile metadata.
3. **Persistent browser/task environment (strategic):** persist owner-scoped
   resource identity and history, report restart loss truthfully, expose
   console/network/screenshot history, and make agent versus operator control
   unambiguous. Exact PTY/browser-process reattachment is not shared harness
   parity; add it only through a surviving broker/adapter that can prove the
   same process or page target. Opening a replacement shell or last URL must
   use a new generation and enumerate what was not restored.
4. **Per-task worktrees and handoff:** create, inspect, apply, merge, and clean
   isolated worktrees; hand a task between shared/local/worktree modes without
   losing conversation identity.
5. **Deepen context controls:** manual context revisions, immutable summaries,
   fresh replay, and transcript-preserving inspection are delivered. Add
   automatic/provider-native compaction, semantic summary verification,
   operator-controlled retention policy, and broader provider support without
   weakening exact source-hash provenance.
6. **Deepen durable goals:** objective, known-usage budgets, evidence,
   verification, and pause/resume/block/complete state are delivered. Add
   graph-composable goal controls, safe automatic goal drive, richer verifier
   policies, and explicit follow-up-goal queues.
7. **Deepen automations and background operations:** local-host schedules,
   exact occurrence history, in-app notifications, and deny-only unattended
   execution are delivered. Add hosted/provider-native adapters, approval
   expiry, safe write-capable sandbox profiles, managed worktree retention,
   and optional external notification delivery without weakening the durable
   host ledger.
8. **Remote development and control:** SSH/WSL/container workspaces and secure
   authenticated remote/web attachment to the same durable task.

### P2: parity polish and ecosystem depth

1. IDE extensions and deep-link/handoff protocol.
2. Task import/export and shareable sanitized run bundles.
3. Custom themes/keymaps and accessibility audit for web and TUI.
4. Usage dashboards, provider entitlement health, quota forecasting, and
   operator-configurable routing cost policy.
5. Repository wiki/indexing and symbol-aware navigation.

## Current verdict

SpagheDAG already has a credible orchestration engine and several capabilities
the reference products do not combine: provider-neutral routing, a typed
visual control language, selective cross-model experiments, conservative
contextual model learning, and an editable knowledge base. Its web workbench
also has real files, Git diff, PTY terminal, and controllable browser surfaces.

It is not yet at general harness parity. Durable project admission and
cross-surface attach/continuation are now credible foundations. Durable task
commands prevent accidental duplicate operator mutations, and the new runtime
audit exposes uncertain brokered effects instead of hiding them. But durable
events still remain broader than durable execution: a server restart can
reconstruct the exact frontier for the narrow pure linear scheduler and can
continue a native model session, but cannot yet restore model/adaptive/fanout
graph state or mediate and reconcile every side effect.
Baseline task lifecycle, typed context input, persistent instruction delivery,
frozen cross-surface Skills/saved commands, task-admitted plugin Skills/MCP,
host-bound goals, isolated latest-boundary forks, manual fresh-replay
compaction, and the bounded file-checkpoint foundation are now credible.
Conversation rewind is an
explicit fork and file restore is a separate operation; combined rewind stays
unsupported rather than being simulated. The remaining extension plane—MCP
OAuth/live discovery and enforcement, managed-MCP/compaction hook coverage,
durable child-agent topology, enforced imported tool policy, catalog
refresh, and mid-turn model-driven Skill loading—is still incomplete. Terminal clients
still lack inline `@`, transcript-rich preview,
first-class Git-mutation/review and browser controls
expected from Codex CLI, Claude Code, Kimi Code, or ZCode.

The release criterion should therefore be simple: **the graph and adaptive
memory are the differentiators, while the P0 list is the admission price.** A
feature is not complete until its engine state is durable and the relevant
web, TUI, and headless workflows meet the same acceptance test.
