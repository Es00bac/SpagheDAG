import type { TaskEventEnvelope, Usage, WsEvent } from '../types.js';
import { INSTRUCTION_COLOR } from '../instructions.js';
import { EXTENSION_COLOR, shortHash } from '../extensions.js';
import { formatMcpSessionConfigurationHuman, MCP_COLOR } from '../mcp.js';
import { formatPluginSessionConfigurationHuman, PLUGIN_COLOR } from '../plugins.js';
import { formatHookLifecycleEventHuman, HOOK_COLOR } from '../hooks.js';
import { AGENT_PROFILE_COLOR, formatAgentProfileLifecycleEventHuman } from '../agentProfiles.js';

/** Exact terminal approximations of the node palette used by the graph editor. */
export const TUI_STAGE_COLORS = {
  input: '#8b949e',
  profile: '#4fc3d7',
  agentProfile: AGENT_PROFILE_COLOR,
  instruction: INSTRUCTION_COLOR,
  extension: EXTENSION_COLOR,
  mcp: MCP_COLOR,
  plugin: PLUGIN_COLOR,
  hook: HOOK_COLOR,
  provider: '#7ee787',
  comparison: '#e7a84f',
  logic: '#ef7994',
  routing: '#f1cc68',
  loop: '#4fc3d7',
  data: '#44c7b0',
  assessment: '#e7a84f',
  plan: '#aa8cf2',
  memory: '#5bd6c2',
  reflection: '#d69df2',
  reasoning: '#bc8cff',
  adaptive: '#7ee787',
  model: '#58a6ff',
  review: '#f778ba',
  parallel: '#e3b341',
  merge: '#39c5cf',
  output: '#3fb950',
  muted: '#8b949e',
  error: '#e56a6a',
} as const;

export interface TuiEventLine {
  text: string;
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
}

export interface TuiEventPresentation {
  lines: TuiEventLine[];
  /** Streaming assistant text is held in the live viewport until a boundary. */
  appendText?: string;
  flushLive?: boolean;
  /** `undefined` leaves the active node unchanged; `null` clears it. */
  liveNode?: string | null;
  liveColor?: string;
  terminal?: boolean;
}

export type NormalizedTaskEvent = WsEvent | ({ type: string } & Record<string, unknown>);

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function routingTypeLabel(value: unknown): string {
  if (typeof value === 'string') return value;
  const type = recordOf(value);
  if (type.kind === 'record') return typeof type.name === 'string' ? `record<${type.name}>` : 'record';
  if (type.kind === 'list' || type.kind === 'envelope') return `${type.kind}<${routingTypeLabel(type.item)}>`;
  return 'any';
}

function numberValue(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function safeJson(value: unknown, indentation?: number): string {
  try {
    const encoded = JSON.stringify(value, null, indentation);
    return typeof encoded === 'string' ? encoded : String(value);
  } catch {
    return String(value);
  }
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(contentText).join('');
  const object = recordOf(value);
  if (typeof object.text === 'string') return object.text;
  if (object.content !== undefined) return contentText(object.content);
  return '';
}

function preview(value: unknown, max = 180): string {
  const text = oneLine(contentText(value) || (typeof value === 'string' ? value : safeJson(value)));
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function detailHint(seq: number): string {
  return ` · /event ${seq}`;
}

function duration(value: unknown): string {
  const ms = numberValue(value, -1);
  return ms >= 0 ? ` · ${(ms / 1000).toFixed(1)}s` : '';
}

function loopStackSummary(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return 'root flow';
  return value.map((item) => {
    const frame = recordOf(item);
    return `${stringValue(frame.loopId, '?')} ${numberValue(frame.iteration)}`;
  }).join(' › ');
}

export function usageSummary(value: Usage | undefined): string {
  if (!value) return '';
  const parts: string[] = [];
  if (typeof value.inputTokens === 'number') parts.push(`in ${value.inputTokens}`);
  if (typeof value.outputTokens === 'number') parts.push(`out ${value.outputTokens}`);
  for (const [key, item] of Object.entries(value)) {
    if (key === 'inputTokens' || key === 'outputTokens' || typeof item !== 'number') continue;
    parts.push(`${key} ${item}`);
  }
  return parts.length ? `(${parts.join(', ')})` : '';
}

function stageFromNode(nodeId: string, provider?: string): {
  name: string;
  color: string;
} {
  const normalized = nodeId.toLowerCase();
  if (/judge|review|verify|critic/.test(normalized)) {
    return { name: /judge/.test(normalized) ? 'judge' : 'review', color: TUI_STAGE_COLORS.review };
  }
  if (/compare|experiment|duel/.test(normalized)) {
    return { name: 'comparison', color: TUI_STAGE_COLORS.comparison };
  }
  if (/reflection|reflect/.test(normalized)) {
    return { name: 'reflection', color: TUI_STAGE_COLORS.reflection };
  }
  if (/memory|recall|knowledge/.test(normalized)) {
    return { name: 'memory', color: TUI_STAGE_COLORS.memory };
  }
  if (/classif|route|branch|switch|condition/.test(normalized)) {
    return { name: 'routing', color: TUI_STAGE_COLORS.routing };
  }
  if (/profile/.test(normalized)) return { name: 'profile', color: TUI_STAGE_COLORS.profile };
  if (/plan|propose/.test(normalized)) return { name: 'plan', color: TUI_STAGE_COLORS.plan };
  if (/fanout|parallel/.test(normalized)) {
    return { name: 'parallel', color: TUI_STAGE_COLORS.parallel };
  }
  if (/merge/.test(normalized)) return { name: 'merge', color: TUI_STAGE_COLORS.merge };
  if (/output|final/.test(normalized)) return { name: 'output', color: TUI_STAGE_COLORS.output };
  if (/adaptive/.test(normalized)) return { name: 'adaptive', color: TUI_STAGE_COLORS.adaptive };
  if (provider || /model|agent|execute|generation/.test(normalized)) {
    return { name: 'generation', color: TUI_STAGE_COLORS.model };
  }
  return { name: 'stage', color: TUI_STAGE_COLORS.muted };
}

function adaptiveStage(stage: string): { label: string; color: string } {
  switch (stage) {
    case 'profile':
      return { label: 'ANALYZE', color: TUI_STAGE_COLORS.profile };
    case 'plan':
    case 'propose':
      return { label: stage.toUpperCase(), color: TUI_STAGE_COLORS.plan };
    case 'judge':
      return { label: 'JUDGE', color: TUI_STAGE_COLORS.review };
    case 'execute':
      return { label: 'GENERATE', color: TUI_STAGE_COLORS.model };
    case 'verify':
      return { label: 'VERIFY', color: TUI_STAGE_COLORS.review };
    case 'replan':
      return { label: 'REPLAN', color: TUI_STAGE_COLORS.comparison };
    default:
      return { label: stage.toUpperCase() || 'ADAPT', color: TUI_STAGE_COLORS.adaptive };
  }
}

function planSummary(value: unknown): { count?: number; preview: string } {
  const root = recordOf(value);
  const collection = Array.isArray(value)
    ? value
    : Array.isArray(root.entries)
      ? root.entries
      : Array.isArray(root.steps)
        ? root.steps
        : Array.isArray(root.plan)
          ? root.plan
          : undefined;
  if (!collection) return { preview: preview(value) };
  const samples = collection.slice(0, 3).map((item, index) => {
    const row = recordOf(item);
    const text = stringValue(row.content) || stringValue(row.text) || stringValue(row.title) || preview(item, 80);
    const status = stringValue(row.status);
    return `${index + 1}. ${oneLine(text)}${status ? ` [${status}]` : ''}`;
  });
  return {
    count: collection.length,
    preview: `${samples.join(' · ')}${collection.length > samples.length ? ` · +${collection.length - samples.length} more` : ''}`,
  };
}

function toolIdentity(value: unknown): { title: string; status?: string; summary?: string } {
  const tool = recordOf(value);
  const rawInput = recordOf(tool.rawInput);
  const title = stringValue(tool.title) || stringValue(tool.name) || stringValue(tool.kind) || 'tool';
  const status = stringValue(tool.status) || undefined;
  const command = stringValue(rawInput.command);
  const path = stringValue(rawInput.path);
  const summary = command || path || preview(tool.content ?? tool.rawInput ?? value, 130) || undefined;
  return { title, status, summary };
}

function statusColor(status: string): string {
  if (/fail|error|cancel|reject/.test(status.toLowerCase())) return TUI_STAGE_COLORS.error;
  if (/interrupt/.test(status.toLowerCase())) return TUI_STAGE_COLORS.comparison;
  if (/ok|complete|success|succeed|selected|resolved/.test(status.toLowerCase())) return TUI_STAGE_COLORS.output;
  if (/run|dispatch|admit/.test(status.toLowerCase())) return TUI_STAGE_COLORS.model;
  if (/limit|wait|pending|request/.test(status.toLowerCase())) return TUI_STAGE_COLORS.comparison;
  return TUI_STAGE_COLORS.muted;
}

/**
 * Keep the complete payload but make the v1 envelope discriminator authoritative.
 * This also lets an older TUI display future event types without unsafe casts.
 */
export function normalizeTaskEventEnvelope(envelope: TaskEventEnvelope): NormalizedTaskEvent {
  return { ...recordOf(envelope.payload), type: envelope.type } as NormalizedTaskEvent;
}

/** Render one normalized event as a compact, color-coded TUI projection. */
export function presentTaskEvent(
  envelope: TaskEventEnvelope,
  event: NormalizedTaskEvent = normalizeTaskEventEnvelope(envelope),
): TuiEventPresentation {
  const seq = envelope.seq;
  const value = event as Record<string, unknown>;
  const nodeId = stringValue(value.nodeId, 'runtime');

  switch (event.type) {
    case 'automation-origin': {
      return {
        lines: [{
          text: `[${seq}] ◷ automation occurrence · ${stringValue(value.occurrenceId, '?')}`
            + ` · automation ${stringValue(value.automationId, '?')}`
            + ` · definition ${numberValue(value.definitionRevision)}`
            + ` · ${stringValue(value.trigger, 'scheduled')}/${stringValue(value.targetKind, 'task')}`
            + detailHint(seq),
          color: TUI_STAGE_COLORS.reflection,
          bold: true,
        }, {
          text: `    slot ${numberValue(value.scheduledFor)} / UTC ${numberValue(value.scheduledUtc)}`
            + ` · captured ${numberValue(value.capturedAt)} · dispatched ${value.dispatchedAt === undefined ? 'pending' : numberValue(value.dispatchedAt)}`
            + ` · template ${stringValue(value.templateDigest, '?')} · selector ${stringValue(value.selectorDigest, '?')}`
            + ` · task snapshot ${stringValue(value.taskSnapshotDigest, '?')}`,
          color: TUI_STAGE_COLORS.reflection,
          dimColor: true,
        }],
      };
    }
    case 'prompt-queue': {
      const action = stringValue(value.action, 'enqueued');
      const queueItemId = stringValue(value.queueItemId, '?');
      const turnId = stringValue(value.turnId);
      return {
        flushLive: action === 'admitted',
        lines: [{
          text: `[${seq}] ${action === 'cancelled' ? '⊘' : action === 'admitted' ? '▶' : '＋'} queue ${action}`
            + ` · #${numberValue(value.ordinal)} · ${queueItemId} · node ${nodeId}`
            + `${turnId ? ` → turn ${turnId}` : ''}`
            + `${stringValue(value.goalId) ? ` · goal ${stringValue(value.goalId)}` : ''}`
            + `${stringValue(value.contextRevisionId) ? ` · context ${stringValue(value.contextRevisionId)}` : ''}`
            + detailHint(seq),
          color: action === 'cancelled'
            ? TUI_STAGE_COLORS.error
            : action === 'admitted'
              ? TUI_STAGE_COLORS.model
              : TUI_STAGE_COLORS.input,
          bold: action === 'admitted',
        }],
      };
    }
    case 'goal-state': {
      const state = stringValue(value.state, 'active');
      const color = state === 'complete'
        ? TUI_STAGE_COLORS.output
        : state === 'cancelled'
          ? TUI_STAGE_COLORS.error
          : state === 'blocked'
            ? TUI_STAGE_COLORS.comparison
            : TUI_STAGE_COLORS.memory;
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ◉ goal ${state} · ${stringValue(value.goalId, '?')}`
            + `${stringValue(value.previousState) ? ` · from ${stringValue(value.previousState)}` : ''}`
            + `${value.budgetBlocked === true ? ' · budget blocked' : ''}`
            + `${stringValue(value.reason) ? ` · ${preview(value.reason, 150)}` : ''}`
            + `${stringValue(value.commandId) ? ` · command ${stringValue(value.commandId)}` : ''}`
            + detailHint(seq),
          color,
          bold: true,
        }],
      };
    }
    case 'goal-evidence': {
      const outcome = stringValue(value.outcome, 'neutral');
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ◈ goal evidence · ${outcome} ${stringValue(value.kind, 'record')}`
            + ` · goal ${stringValue(value.goalId, '?')} · ${stringValue(value.evidenceId, '?')}`
            + ` · ${preview(value.summary, 180)}${detailHint(seq)}`,
          color: outcome === 'contradicts' ? TUI_STAGE_COLORS.comparison : TUI_STAGE_COLORS.memory,
          bold: outcome !== 'neutral',
        }],
      };
    }
    case 'goal-verification': {
      const status = stringValue(value.status, 'pending');
      const evidenceCount = Array.isArray(value.evidenceIds) ? value.evidenceIds.length : 0;
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ✓ goal verification ${status} · ${stringValue(value.goalId, '?')}`
            + ` · evidence ${evidenceCount}`
            + `${stringValue(value.summary) ? ` · ${preview(value.summary, 170)}` : ''}${detailHint(seq)}`,
          color: status === 'verified'
            ? TUI_STAGE_COLORS.review
            : status === 'failed'
              ? TUI_STAGE_COLORS.error
              : TUI_STAGE_COLORS.memory,
          bold: true,
        }],
      };
    }
    case 'task-fork':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⑂ fork ${stringValue(value.action, 'created')} · parent ${stringValue(value.parentTaskId, '?')}`
            + ` → child ${stringValue(value.childTaskId, '?')}`
            + ` · turn ${stringValue(value.baseTurnId, '?')}@${numberValue(value.baseEventSeq)}`
            + ` · isolated Git worktree · goals ${stringValue(value.goalInheritance, 'none')}`
            + detailHint(seq),
          color: TUI_STAGE_COLORS.parallel,
          bold: true,
        }],
      };
    case 'context-revision':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ◇ context ${stringValue(value.action, 'created')} · ${stringValue(value.contextRevisionId, '?')}`
            + ` · ${stringValue(value.kind, 'initial')}`
            + ` · source ${numberValue(value.sourceFromSeq)}-${numberValue(value.sourceToSeq)}`
            + ` · ${stringValue(value.sourceSha256, '?').slice(0, 16)}…`
            + `${stringValue(value.parentContextRevisionId) ? ` · parent ${stringValue(value.parentContextRevisionId)}` : ''}`
            + detailHint(seq),
          color: TUI_STAGE_COLORS.reflection,
          bold: stringValue(value.action) === 'activated',
        }],
      };
    case 'queue-state': {
      const mode = stringValue(value.mode, 'running');
      const admission = stringValue(value.admission, 'eligible');
      const reason = stringValue(value.reason);
      if (admission === 'blocked') {
        return {
          flushLive: true,
          lines: [{
            text: `[${seq}] ■ queue BLOCKED · ${reason || 'admission blocked'}`
              + ` · mode ${mode} · command ${stringValue(value.commandId, '?')}${detailHint(seq)}`,
            color: TUI_STAGE_COLORS.error,
            bold: true,
          }],
        };
      }
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ${mode === 'paused' ? 'Ⅱ' : '▶'} queue ${mode} · admission ${admission}`
            + `${reason ? ` · ${reason}` : ''}`
            + ` · command ${stringValue(value.commandId, '?')}${detailHint(seq)}`,
          color: mode === 'paused' ? TUI_STAGE_COLORS.comparison : TUI_STAGE_COLORS.output,
          bold: true,
        }],
      };
    }
    case 'turn-state': {
      const status = stringValue(value.status, 'admitted');
      return {
        flushLive: true,
        liveNode: nodeId,
        liveColor: statusColor(status),
        lines: [{
          text: `[${seq}] turn ${stringValue(value.turnId, envelope.turnId)} · ${status} · node ${nodeId}`
            + `${stringValue(value.queueItemId) ? ` · queue ${stringValue(value.queueItemId)}` : ''}`
            + `${stringValue(value.goalId) ? ` · goal ${stringValue(value.goalId)}` : ''}`
            + `${stringValue(value.contextRevisionId) ? ` · context ${stringValue(value.contextRevisionId)}` : ''}`
            + detailHint(seq),
          color: statusColor(status),
          bold: status === 'running' || status === 'waiting_approval',
        }],
      };
    }
    case 'turn-control': {
      const action = stringValue(value.action, 'interrupt-requested');
      if (action.startsWith('steer-')) {
        const injected = action === 'steer-injected';
        const failed = action === 'steer-rejected';
        const promptBytes = numberValue(value.promptBytes, -1);
        const promptSha256 = stringValue(value.promptSha256);
        const hookActivationId = stringValue(value.hookActivationId);
        const effectivePromptBytes = numberValue(value.effectivePromptBytes, -1);
        const effectivePromptSha256 = stringValue(value.effectivePromptSha256);
        const modified = hookActivationId.length > 0
          && effectivePromptBytes >= 0
          && effectivePromptSha256.length > 0;
        const color = injected
          ? TUI_STAGE_COLORS.output
          : failed
            ? TUI_STAGE_COLORS.error
            : action === 'steer-uncertain'
              ? TUI_STAGE_COLORS.comparison
              : TUI_STAGE_COLORS.model;
        return {
          flushLive: true,
          lines: [
            {
              text: `[${seq}] ↪ ${action} · turn ${stringValue(value.turnId, envelope.turnId)}`
                + `${stringValue(value.nodeId) ? ` · node ${stringValue(value.nodeId)}` : ''}`
                + `${stringValue(value.backend) ? ` · ${stringValue(value.backend)}` : ''}`
                + `${stringValue(value.sessionId) ? ` · session ${stringValue(value.sessionId)}` : ''}`
                + `${stringValue(value.effectId) ? ` · effect ${stringValue(value.effectId)}` : ''}`
                + `${stringValue(value.reason) ? ` · ${stringValue(value.reason)}` : ''}`
                + ` · command ${stringValue(value.commandId, '?')}${detailHint(seq)}`,
              color,
              bold: injected || failed || action === 'steer-uncertain',
            },
            ...((promptBytes >= 0 && promptSha256)
              ? [{
                  text: `    submitted raw text · ${promptBytes} UTF-8 bytes · SHA-256 ${promptSha256}`,
                  color,
                  dimColor: true,
                }]
              : []),
            ...((action === 'steer-prepared')
              ? [{
                  text: '    adapter-bound bytes not determined yet',
                  color,
                  dimColor: true,
                }]
              : modified
                ? [{
                    text: `    adapter-bound after hook ${hookActivationId} · ${effectivePromptBytes} UTF-8 bytes`
                      + ` · SHA-256 ${effectivePromptSha256} · added hook context is not exposed`,
                    color,
                    dimColor: true,
                  }]
                : [{
                    text: action === 'steer-rejected'
                      ? '    no hook-modified adapter-bound payload recorded'
                      : '    adapter-bound payload unchanged',
                    color,
                    dimColor: true,
                  }]),
            ...(injected
              ? [{
                  text: '    adapter accepted delivery · model consumption is not proven',
                  color,
                  dimColor: true,
                }]
              : []),
          ],
        };
      }
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⚠ ${action} · turn ${stringValue(value.turnId, envelope.turnId)}`
            + ` · command ${stringValue(value.commandId, '?')}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.comparison,
          bold: true,
        }],
      };
    }
    case 'turn-end': {
      const status = stringValue(value.status, 'failed');
      return {
        flushLive: true,
        liveNode: null,
        terminal: true,
        lines: [
          {
            text: `── turn ${stringValue(value.turnId, envelope.turnId)} ${status}`
              + `${stringValue(value.queueItemId) ? ` · queue ${stringValue(value.queueItemId)}` : ''}`
              + ` ${usageSummary(value.totalUsage as Usage | undefined)} · recovery ${stringValue(value.recoveryState, 'none')} · seq ${seq} ──`,
            color: statusColor(status),
            bold: true,
          },
          ...(stringValue(value.reason)
            ? [{ text: `    ${stringValue(value.reason)}`, color: statusColor(status), dimColor: true }]
            : []),
        ],
      };
    }
    case 'node-start': {
      const provider = stringValue(value.provider);
      const model = stringValue(value.model);
      const effort = stringValue(value.effort);
      const stage = stageFromNode(nodeId, provider);
      const target = provider ? `${provider}${model ? `/${model}` : ''}` : '';
      return {
        flushLive: true,
        liveNode: nodeId,
        liveColor: stage.color,
        lines: [{
          text: `── ${stage.name} · node ${nodeId}${target ? ` · ${target}` : ''}${effort ? ` · reasoning ${effort}` : ''}`
            + `${stringValue(value.agentProfileId) ? ` · profile ${stringValue(value.agentProfileId)} / ${stringValue(value.agentProfileRevisionId, '?')}` : ''} ──`,
          color: stringValue(value.agentProfileId) ? TUI_STAGE_COLORS.agentProfile : stage.color,
          bold: true,
        }],
      };
    }
    case 'agent-profile-bound':
    case 'agent-lane-result': {
      let line: string;
      try {
        line = formatAgentProfileLifecycleEventHuman(event);
      } catch (error) {
        line = `invalid Agent Profile lifecycle evidence: ${error instanceof Error ? error.message : String(error)}`;
      }
      const invalid = line.startsWith('invalid');
      return {
        flushLive: true,
        liveNode: event.type === 'agent-lane-result' ? null : nodeId,
        liveColor: invalid ? TUI_STAGE_COLORS.error : TUI_STAGE_COLORS.agentProfile,
        lines: [{
          text: `[${seq}] ◈ ${line}${detailHint(seq)}`,
          color: invalid ? TUI_STAGE_COLORS.error : TUI_STAGE_COLORS.agentProfile,
          bold: true,
        }],
      };
    }
    case 'text':
      return {
        lines: [],
        appendText: stringValue(value.delta),
        liveNode: nodeId,
      };
    case 'agent-session': {
      const backend = stringValue(value.backend, 'agent');
      const resumed = value.resumed === true;
      return {
        lines: [{
          text: `[${seq}] ◈ ${backend} session ${resumed ? 'resumed' : 'created'} · ${stringValue(value.sessionId, 'unknown')}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.model,
          dimColor: true,
        }],
      };
    }
    case 'reference-delivery': {
      const provider = stringValue(value.provider, 'provider');
      const model = stringValue(value.model, '?');
      const referenceType = stringValue(value.referenceType, 'reference');
      const label = stringValue(value.label) || stringValue(value.referenceId, '?');
      const phase = stringValue(value.phase, 'prepared');
      const mode = stringValue(value.mode, 'metadata_only');
      const reason = stringValue(value.reason, 'delivery policy selected');
      return {
        flushLive: true,
        liveNode: nodeId,
        liveColor: TUI_STAGE_COLORS.profile,
        lines: [
          {
            text: `[${seq}] ◫ context · ${nodeId} · ${provider}/${model} · ${label} (${referenceType}) · ${phase}/${mode}${value.truncated === true ? ' · truncated' : ''}${detailHint(seq)}`,
            color: TUI_STAGE_COLORS.profile,
            bold: true,
          },
          {
            text: `    delivery plan: ${preview(reason, 210)} · node/turn outcome confirms completion`,
            color: TUI_STAGE_COLORS.profile,
            dimColor: true,
          },
        ],
      };
    }
    case 'instruction-delivery': {
      const provider = stringValue(value.provider, 'provider');
      const model = stringValue(value.model, '?');
      const phase = stringValue(value.phase, 'prepared');
      const digest = stringValue(value.digest, '?');
      const ids = Array.isArray(value.instructionIds)
        ? value.instructionIds.filter((item): item is string => typeof item === 'string')
        : [];
      const sourceCount = numberValue(value.sourceCount, ids.length);
      const totalBytes = numberValue(value.totalBytes);
      const visibleIds = ids.slice(0, 3).join(', ');
      const omittedIds = Math.max(0, ids.length - 3);
      const idSummary = visibleIds
        ? ` · ids ${visibleIds}${omittedIds ? `, +${omittedIds}` : ''}`
        : '';
      return {
        flushLive: true,
        liveNode: nodeId,
        liveColor: TUI_STAGE_COLORS.instruction,
        lines: [
          {
            text: `[${seq}] ◈ instructions · ${nodeId} · ${provider}/${model} · ${phase}`
              + ` · ${sourceCount} source${sourceCount === 1 ? '' : 's'}${idSummary}`
              + ` · ${Math.max(0, Math.floor(totalBytes)).toLocaleString('en-US')} bytes`
              + ` · digest ${digest.length > 16 ? `${digest.slice(0, 16)}…` : digest}`
              + `${value.truncated === true ? ' · TRUNCATED' : ''}${detailHint(seq)}`,
            color: TUI_STAGE_COLORS.instruction,
            bold: true,
          },
          {
            text: `    frozen delivery plan: ${preview(value.reason, 205) || 'instruction policy selected'} · /event preserves the full envelope`,
            color: TUI_STAGE_COLORS.instruction,
            dimColor: true,
          },
        ],
      };
    }
    case 'extension-catalog-delivery': {
      const provider = stringValue(value.provider, 'provider');
      const model = stringValue(value.model, '?');
      const effort = stringValue(value.effort);
      const digest = stringValue(value.catalogDigest, '?');
      const candidates = Array.isArray(value.candidateIds) ? value.candidateIds.length : 0;
      const selected = Array.isArray(value.selectedIds) ? value.selectedIds.length : 0;
      const omitted = Array.isArray(value.omittedIds) ? value.omittedIds.length : 0;
      const metadataBytes = numberValue(value.metadataBytes);
      const budgetBytes = numberValue(value.budgetBytes);
      const ambient = stringValue(value.ambientRuntimeControl, 'uncontrolled');
      return {
        flushLive: true,
        liveNode: nodeId,
        liveColor: TUI_STAGE_COLORS.extension,
        lines: [
          {
            text: `[${seq}] ◇ extension catalog · ${nodeId} · ${provider}/${model}`
              + `${effort ? ` · reasoning ${effort}` : ''} · ${stringValue(value.phase, 'prepared')}`
              + ` · candidates ${candidates} · selected ${selected} · omitted ${omitted}`
              + ` · ${metadataBytes}/${budgetBytes} metadata bytes`
              + ` · digest ${shortHash(digest)}`
              + `${value.truncated === true ? ' · TRUNCATED' : ''}`
              + ` · ambient ${ambient}${detailHint(seq)}`,
            color: TUI_STAGE_COLORS.extension,
            bold: true,
          },
          {
            text: `    ${preview(value.reason, 150) || 'bounded metadata prepared'}`
              + ` · ambient: ${preview(value.ambientRuntimeReason, 125) || 'not reported'}`
              + ` · envelope ${stringValue(value.providerEnvelopeVersion, '?')}`
              + ` · logical ${shortHash(stringValue(value.logicalPayloadSha256, '?'))}`,
            color: TUI_STAGE_COLORS.extension,
            dimColor: true,
          },
        ],
      };
    }
    case 'extension-invocation': {
      const provider = stringValue(value.provider);
      const model = stringValue(value.model);
      const effort = stringValue(value.effort);
      const target = provider ? `${provider}${model ? `/${model}` : ''}` : 'host preparation';
      const support = stringValue(value.support, 'unsupported');
      const phase = stringValue(value.phase, 'prepared');
      const resources = Array.isArray(value.selectedResourceIds) ? value.selectedResourceIds.length : 0;
      const manifestOnly = Array.isArray(value.manifestOnlyResourceIds) ? value.manifestOnlyResourceIds.length : 0;
      const ambient = stringValue(value.ambientRuntimeControl);
      const diagnostic = recordOf(value.diagnostic);
      return {
        flushLive: true,
        ...(value.nodeId !== undefined ? { liveNode: nodeId } : {}),
        liveColor: TUI_STAGE_COLORS.extension,
        lines: [
          {
            text: `[${seq}] ◆ ${stringValue(value.extensionKind, 'extension')}/${stringValue(value.activation, 'explicit')}`
              + ` · ${stringValue(value.name, '?')} · ${phase} · ${support}`
              + ` · ${target}${effort ? ` · reasoning ${effort}` : ''}`
              + ` · args ${numberValue(value.argsBytes)} B · rendered ${numberValue(value.renderedBytes)} B`
              + ` · resources ${resources} text + ${manifestOnly} manifest-only`
              + ` · hash ${shortHash(stringValue(value.renderedSha256, '?'))}`
              + `${ambient ? ` · ambient ${ambient}` : ''}${detailHint(seq)}`,
            color: TUI_STAGE_COLORS.extension,
            bold: true,
          },
          {
            text: `    ${stringValue(value.extensionId, '?')} · invocation ${stringValue(value.invocationId, '?')}`
              + ` · why: ${preview(value.reason, 190) || 'not reported'}`,
            color: TUI_STAGE_COLORS.extension,
            dimColor: true,
          },
          ...(Object.keys(diagnostic).length > 0 ? [{
            text: `    ${stringValue(diagnostic.severity, 'warning').toUpperCase()} ${stringValue(diagnostic.code, 'EXTENSION_DIAGNOSTIC')}: ${preview(diagnostic.message, 190)}`,
            color: stringValue(diagnostic.severity) === 'error' ? TUI_STAGE_COLORS.error : TUI_STAGE_COLORS.comparison,
          }] : []),
        ],
      };
    }
    case 'mcp-session-configuration': {
      const lines = formatMcpSessionConfigurationHuman(
        event as Extract<WsEvent, { type: 'mcp-session-configuration' }>,
      );
      return {
        flushLive: true,
        liveNode: nodeId,
        liveColor: TUI_STAGE_COLORS.mcp,
        lines: lines.map((line, index) => ({
          text: index === 0
            ? `[${seq}] ◉ ${line}${detailHint(seq)}`
            : `    ${line}`,
          color: TUI_STAGE_COLORS.mcp,
          bold: index === 0,
          dimColor: index > 0,
        })),
      };
    }
    case 'plugin-session-configuration': {
      let lines: string[];
      try {
        lines = formatPluginSessionConfigurationHuman(event);
      } catch (error) {
        lines = [`invalid plugin session evidence: ${error instanceof Error ? error.message : String(error)}`];
      }
      return {
        flushLive: true,
        liveColor: TUI_STAGE_COLORS.plugin,
        lines: lines.map((line, index) => ({
          text: index === 0 ? `[${seq}] ◈ ${line}${detailHint(seq)}` : `    ${line}`,
          color: index === 0 && lines[0]?.startsWith('invalid')
            ? TUI_STAGE_COLORS.error
            : TUI_STAGE_COLORS.plugin,
          bold: index === 0,
          dimColor: index > 0,
        })),
      };
    }
    case 'hook-activation':
    case 'hook-run':
    case 'hook-decision': {
      let lines: string[];
      try {
        lines = formatHookLifecycleEventHuman(event);
      } catch (error) {
        lines = [`invalid hook lifecycle evidence: ${error instanceof Error ? error.message : String(error)}`];
      }
      const terminal = event.type === 'hook-decision'
        || ['settled', 'needs_operator', 'succeeded', 'failed', 'timed_out', 'uncertain', 'skipped_untrusted'].includes(stringValue(value.phase));
      const blocked = value.phase === 'needs_operator' || value.outcome === 'needs_operator' || value.requiredFailure === true;
      return {
        flushLive: true,
        liveColor: blocked ? TUI_STAGE_COLORS.error : TUI_STAGE_COLORS.hook,
        lines: lines.map((line, index) => ({
          text: index === 0 ? `[${seq}] ◇ ${line}${detailHint(seq)}` : `    ${line}`,
          color: lines[0]?.startsWith('invalid') || blocked
            ? TUI_STAGE_COLORS.error
            : TUI_STAGE_COLORS.hook,
          bold: index === 0,
          dimColor: index > 0,
        })),
        ...(terminal ? { liveNode: null } : {}),
      };
    }
    case 'git-operation': {
      const operation = stringValue(value.operation, 'operation');
      const phase = stringValue(value.phase, 'prepared');
      const paths = Array.isArray(value.paths) ? value.paths.length : 0;
      const checkpoint = stringValue(value.safetyCheckpointId);
      const commit = stringValue(value.commitOid);
      const color = phase === 'applied'
        ? TUI_STAGE_COLORS.output
        : TUI_STAGE_COLORS.comparison;
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⎇ git ${operation} · ${phase} · ${paths} path${paths === 1 ? '' : 's'}`
            + ` · receipt ${stringValue(value.commandId, '?')}`
            + ` · effect ${stringValue(value.effectId, '?')}`
            + `${checkpoint ? ` · safety checkpoint ${checkpoint}` : ''}`
            + `${commit ? ` · commit ${commit}` : ''}`
            + `${detailHint(seq)}`,
          color,
          bold: phase === 'applied',
          dimColor: phase !== 'applied',
        }],
      };
    }
    case 'file-checkpoint': {
      const paths = Array.isArray(value.paths) ? value.paths.length : 0;
      const automatic = value.automatic === true;
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ▣ file checkpoint · ${stringValue(value.phase, 'applied')}`
            + ` · ${paths} path${paths === 1 ? '' : 's'}`
            + ` · ${automatic ? 'automatic safety' : 'operator'} checkpoint ${stringValue(value.checkpointId, '?')}`
            + ` · receipt ${stringValue(value.commandId, '?')}${detailHint(seq)}`,
          color: automatic ? TUI_STAGE_COLORS.comparison : TUI_STAGE_COLORS.output,
          bold: true,
        }],
      };
    }
    case 'agent-turn-start':
      return {
        flushLive: true,
        liveNode: nodeId,
        liveColor: TUI_STAGE_COLORS.model,
        lines: [{
          text: `── ${value.continued === true ? 'continued ' : ''}turn · ${nodeId} ──`,
          color: TUI_STAGE_COLORS.model,
          bold: value.continued === true,
        }],
      };
    case 'agent-turn-end': {
      const status = stringValue(value.status, 'error');
      const mark = status === 'ok' ? '✓' : status === 'limit' ? '⚠' : '✗';
      return {
        flushLive: true,
        lines: [{
          text: `${mark} turn ${nodeId} · ${status}${duration(value.durationMs)} ${usageSummary(value.usage as Usage | undefined)}${stringValue(value.error) ? ` · ${stringValue(value.error)}` : ''}`.trimEnd(),
          color: statusColor(status),
        }],
      };
    }
    case 'agent-thought': {
      const summary = preview(value.content, 220) || '(reasoning update)';
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ✦ reasoning · ${nodeId} · ${summary}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.reasoning,
          dimColor: true,
        }],
      };
    }
    case 'agent-plan': {
      const plan = planSummary(value.plan);
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ☷ plan · ${nodeId}${plan.count === undefined ? '' : ` · ${plan.count} step${plan.count === 1 ? '' : 's'}`} · ${plan.preview || '(empty)'}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.plan,
        }],
      };
    }
    case 'tool-call':
    case 'tool-call-update': {
      const payload = event.type === 'tool-call' ? value.toolCall : value.update;
      const tool = toolIdentity(payload);
      const verb = event.type === 'tool-call' ? 'tool' : 'tool update';
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⚙ ${verb} · ${nodeId} · ${tool.title}${tool.status ? ` · ${tool.status}` : ''}${tool.summary ? ` · ${tool.summary}` : ''}${detailHint(seq)}`,
          color: tool.status ? statusColor(tool.status) : TUI_STAGE_COLORS.model,
        }],
      };
    }
    case 'terminal-output': {
      const exit = recordOf(value.exitStatus);
      const exitCode = typeof exit.exitCode === 'number' ? exit.exitCode : undefined;
      const signal = stringValue(exit.signal);
      const result = exitCode === undefined ? (signal ? `signal ${signal}` : 'streaming') : `exit ${exitCode}`;
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ▣ terminal ${stringValue(value.terminalId, '?')} · ${result} · ${preview(value.output, 200) || '(no output)'}${value.truncated === true ? ' · truncated' : ''}${detailHint(seq)}`,
          color: exitCode === undefined ? TUI_STAGE_COLORS.muted : exitCode === 0 ? TUI_STAGE_COLORS.output : TUI_STAGE_COLORS.error,
          dimColor: exitCode === undefined,
        }],
      };
    }
    case 'approval-request': {
      const tool = toolIdentity(value.toolCall);
      const options = Array.isArray(value.options) ? value.options.map(recordOf) : [];
      const requestId = stringValue(value.requestId, '?');
      return {
        flushLive: true,
        lines: [
          {
            text: `[${seq}] ⚠ approval · ${requestId} · ${nodeId} · ${tool.title}${detailHint(seq)}`,
            color: TUI_STAGE_COLORS.routing,
            bold: true,
          },
          ...options.map((option, index) => ({
            text: `    ${index + 1}) ${stringValue(option.optionId, '?').padEnd(28)} ${stringValue(option.name, 'option')} (${stringValue(option.kind, 'choice')})`,
            color: TUI_STAGE_COLORS.routing,
            dimColor: true,
          })),
          {
            text: options.length > 0
              ? `    press 1-${Math.min(9, options.length)} with an empty composer for the oldest pending request`
                + `  ·  /approve ${requestId} <option-id>  or  /reject ${requestId}`
              : `    /approve ${requestId} <option-id>  or  /reject ${requestId}`,
            color: TUI_STAGE_COLORS.routing,
          },
        ],
      };
    }
    case 'approval-resolved': {
      const outcome = stringValue(value.optionId) || stringValue(value.outcome, 'resolved');
      return {
        lines: [{
          text: `[${seq}] ✓ approval ${stringValue(value.requestId, '?')} · ${outcome}`,
          color: statusColor(stringValue(value.outcome, 'resolved')),
          dimColor: true,
        }],
      };
    }
    case 'usage-update': {
      const used = numberValue(value.used);
      const size = numberValue(value.size);
      const percent = size > 0 ? ` · ${Math.min(999, Math.round((used / size) * 100))}%` : '';
      const cost = recordOf(value.cost);
      const costText = typeof cost.amount === 'number'
        ? ` · ${cost.amount} ${stringValue(cost.currency)}`.trimEnd()
        : '';
      return {
        lines: [{
          text: `[${seq}] ◫ context · ${nodeId} · ${used}/${size}${percent}${costText}`,
          color: TUI_STAGE_COLORS.profile,
          dimColor: true,
        }],
      };
    }
    case 'agent-event':
      return {
        lines: [{
          text: `[${seq}] agent event · ${stringValue(value.eventType, 'unknown')} · ${preview(value.payload, 170)}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.muted,
          dimColor: true,
        }],
      };
    case 'backend-log':
      return {
        lines: [{
          text: `[${seq}] ${stringValue(value.backend, 'backend')} · ${preview(value.line, 210)}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.muted,
          dimColor: true,
        }],
      };
    case 'workspace': {
      const path = stringValue(value.path);
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] workspace · ${stringValue(value.branchNodeId, nodeId)} · ${path || stringValue(value.reason) || stringValue(value.isolation)}`,
          color: path ? TUI_STAGE_COLORS.output : TUI_STAGE_COLORS.comparison,
        }],
      };
    }
    case 'recovery':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] recovery · ${stringValue(value.runId, envelope.taskId)} · ${stringValue(value.message, 'interrupted')}`,
          color: TUI_STAGE_COLORS.comparison,
          bold: true,
        }],
      };
    case 'classify':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⋔ classify · ${nodeId} · ${stringValue(value.class, 'unknown')}${stringValue(value.nextNodeId) ? ` → ${stringValue(value.nextNodeId)}` : ''}`,
          color: TUI_STAGE_COLORS.reasoning,
        }],
      };
    case 'condition':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ◇ condition · ${stringValue(value.signal, 'signal')}=${String(value.value)} → ${stringValue(value.branch, String(value.result))}${stringValue(value.nextNodeId) ? ` · next ${stringValue(value.nextNodeId)}` : ''}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.routing,
        }],
      };
    case 'routing-value':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⌁ routing value · ${nodeId}.${stringValue(value.port, '?')} · ${routingTypeLabel(value.dataType)} · ${preview(value.value, 150)}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.profile,
        }],
      };
    case 'route-decision':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ${value.mode === 'switch' ? '⑂' : '◇'} route · ${stringValue(value.branch, '?')}${stringValue(value.nextNodeId) ? ` → ${stringValue(value.nextNodeId)}` : ' · unconnected'} · value ${preview(value.value, 100)}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.routing,
          bold: true,
        }],
      };
    case 'loop-plan-created': {
      const plan = recordOf(value.plan);
      const bounds = recordOf(plan.bounds);
      const conditions = Array.isArray(plan.conditions) ? plan.conditions.length : 0;
      const workItems = recordOf(plan.workItems);
      const candidates = recordOf(plan.modelCandidates);
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⟳+ loop plan · ${preview(plan.purpose, 90)} · ${stringValue(plan.targetLoopId, '?')}:${stringValue(plan.entryId, '?')} · ≤${numberValue(bounds.maxIterations)} iterations · ${conditions} condition${conditions === 1 ? '' : 's'} · ${Array.isArray(workItems.items) ? workItems.items.length : 0} work · ${Array.isArray(candidates.items) ? candidates.items.length : 0} candidates${Array.isArray(value.loopStack) && value.loopStack.length ? ` · created in ${loopStackSummary(value.loopStack)}` : ''}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.data,
          bold: true,
        }],
      };
    }
    case 'loop-plan-bound':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⟳ bind · ${stringValue(value.loopId, nodeId)}:${stringValue(value.entryId, '?')} · ${preview(value.purpose, 90)} · ≤${numberValue(value.maxIterations)} iterations · ${numberValue(value.workItemCount)} work · ${numberValue(value.modelCandidateCount)} candidates${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.loop,
          bold: true,
        }],
      };
    case 'loop-state': {
      const phase = stringValue(value.phase, 'state');
      const from = numberValue(value.fromIteration);
      const to = typeof value.toIteration === 'number' ? ` → ${numberValue(value.toIteration)}` : '';
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] z⁻¹ loop state ${phase} · ${nodeId} · iteration ${from}${to} · ${routingTypeLabel(value.valueType)} · ${numberValue(value.bytes)} B · ${shortHash(stringValue(value.valueId))} · ${preview(value.reason, 100)}${detailHint(seq)}`,
          color: phase === 'discarded' ? TUI_STAGE_COLORS.comparison : TUI_STAGE_COLORS.data,
          bold: phase === 'committed' || phase === 'finalized',
        }],
      };
    }
    case 'gate-evaluated': {
      const assessment = recordOf(value.assessment);
      const verdict = stringValue(assessment.verdict, 'unknown');
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ƒ gate · ${stringValue(value.conditionId, nodeId)} → ${verdict} · ${loopStackSummary(value.loopStack)} · ${preview(assessment.reason, 120)}${detailHint(seq)}`,
          color: verdict === 'pass' ? TUI_STAGE_COLORS.output : TUI_STAGE_COLORS.assessment,
          bold: true,
        }],
      };
    }
    case 'model-fit-bound': {
      const snapshot = recordOf(value.snapshot);
      const candidates = Array.isArray(snapshot.candidates) ? snapshot.candidates.map(recordOf) : [];
      const known = candidates.filter((candidate) => candidate.known === true).length;
      const preferred = recordOf(snapshot.preferred);
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] FIT snapshot · ${stringValue(snapshot.taskCategory, '?')}/${stringValue(snapshot.projectArea, '?')} · ${known}/${candidates.length} evidenced · ${stringValue(snapshot.stage, '?')} · ${stringValue(preferred.provider) ? `${stringValue(preferred.provider)}/${stringValue(preferred.model)}` : 'no memory preference'} · ${snapshot.costBasis === 'time-token-proxy' ? 'time/token proxy; price unknown' : 'cost unavailable'}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.memory,
          bold: true,
        }],
      };
    }
    case 'model-map-started': {
      const candidates = Array.isArray(value.candidates) ? value.candidates.map(recordOf) : [];
      const visible = candidates.slice(0, 3).map((lane) => {
        return `${stringValue(lane.provider, '?')}/${stringValue(lane.model, '?')}${stringValue(lane.effort) ? `:${stringValue(lane.effort)}` : ''}`;
      }).join(', ');
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⇉ model map · ${nodeId} · ${stringValue(value.stage, '?')} · batch ${stringValue(value.batchId, '?')}`
            + ` · ${candidates.length} candidate${candidates.length === 1 ? '' : 's'} · ≤${numberValue(value.maxParallel)} parallel`
            + `${visible ? ` · ${visible}${candidates.length > 3 ? `, +${candidates.length - 3}` : ''}` : ''}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.parallel,
          bold: true,
        }],
      };
    }
    case 'model-map-result': {
      const status = stringValue(value.status, 'error');
      const mark = status === 'ok' ? '✓' : status === 'limit' ? '⚠' : '✗';
      const effort = stringValue(value.effort);
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ${mark} map lane ${numberValue(value.lane)} · ${stringValue(value.provider, '?')}/${stringValue(value.model, '?')}`
            + `${effort ? ` · reasoning ${effort}` : ''} · ${status}`
            + `${value.outputTruncated === true ? ' · output truncated' : ''}${duration(value.durationMs)}`
            + ` · result ${stringValue(value.resultId, '?')} · batch ${stringValue(value.batchId, '?')} · item ${stringValue(value.sourceItemId, '?')}`
            + `${stringValue(value.error) ? ` · ${preview(value.error, 120)}` : ''}${detailHint(seq)}`,
          color: statusColor(status),
          bold: status !== 'ok',
        }],
      };
    }
    case 'examiner-selected': {
      const alternatives = Array.isArray(value.alternatives) ? value.alternatives.map(recordOf) : [];
      return {
        flushLive: true,
        liveNode: nodeId,
        liveColor: TUI_STAGE_COLORS.review,
        lines: [{
          text: `[${seq}] ◈? examiner selected · ${stringValue(value.provider, '?')}/${stringValue(value.model, '?')}${stringValue(value.effort) ? ` · ${stringValue(value.effort)}` : ''} · ${stringValue(value.selection, '?')} · ${alternatives.filter((candidate) => candidate.qualified === true).length}/${alternatives.length} qualified · ${value.costComparable === true ? 'comparable time/token proxy' : 'cost incomparable; fit rank used'}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.review,
          bold: true,
        }, {
          text: `    why: ${preview(value.reasons, 210)}`,
          color: TUI_STAGE_COLORS.review,
          dimColor: true,
        }],
      };
    }
    case 'synthesis-evaluated': {
      const synthesis = recordOf(value.synthesis);
      const assessment = recordOf(synthesis.assessment);
      const verdict = stringValue(assessment.verdict, 'unknown');
      const judge = recordOf(synthesis.judge);
      const judgeEffort = stringValue(judge.effort);
      const sources = Array.isArray(synthesis.sourceResultIds) ? synthesis.sourceResultIds.length : 0;
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⊕ synthesis · ${stringValue(synthesis.synthesisId, '?')} → ${verdict}`
            + `${typeof assessment.score === 'number' ? ` · ${Math.round(assessment.score * 100)}%` : ''}`
            + ` · judge ${stringValue(judge.provider, stringValue(value.provider, '?'))}/${stringValue(judge.model, stringValue(value.model, '?'))}${judgeEffort ? ` · reasoning ${judgeEffort}` : ''}`
            + ` · ${sources} source result${sources === 1 ? '' : 's'} · rubric ${shortHash(stringValue(synthesis.rubricSha256, '?'))}`
            + `${detailHint(seq)}`,
          color: verdict === 'pass'
            ? TUI_STAGE_COLORS.output
            : verdict === 'fail'
              ? TUI_STAGE_COLORS.error
              : TUI_STAGE_COLORS.muted,
          bold: true,
        }, {
          text: `    ${preview(synthesis.text, 200) || preview(assessment.reason, 200) || '(no synthesis text)'}`,
          color: TUI_STAGE_COLORS.muted,
          dimColor: true,
        }],
      };
    }
    case 'examiner-evaluated': {
      const assessment = recordOf(value.assessment);
      const verdict = stringValue(assessment.verdict, 'unknown');
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ◈? assessment → ${verdict}${typeof assessment.score === 'number' ? ` · ${Math.round(assessment.score * 100)}%` : ''} · threshold ${Math.round(numberValue(value.passThreshold) * 100)}% · ${preview(assessment.reason, 140)}${detailHint(seq)}`,
          color: verdict === 'pass' ? TUI_STAGE_COLORS.output : TUI_STAGE_COLORS.assessment,
          bold: true,
        }],
      };
    }
    case 'loop-enter':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⟳ enter · ${stringValue(value.loopId, nodeId)} via ${stringValue(value.entryId, '?')} · iteration ${numberValue(value.iteration)}/${numberValue(value.maxIterations)} · ${loopStackSummary(value.loopStack)}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.loop,
          bold: true,
        }],
      };
    case 'loop-iteration':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ↻ iteration · ${stringValue(value.loopId, nodeId)} ${numberValue(value.iteration)} · ${stringValue(value.phase, '?')} · ${loopStackSummary(value.loopStack)}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.loop,
        }],
      };
    case 'loop-control': {
      const unwind = Array.isArray(value.unwindLoopIds)
        ? value.unwindLoopIds.filter((item): item is string => typeof item === 'string').join(' → ')
        : '';
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ${value.action === 'break' ? '↗' : '↻'} ${stringValue(value.action, 'next')} → ${stringValue(value.targetLoopId, '?')} · ${unwind ? `unwind ${unwind}` : 'current scope'}${stringValue(value.reason) ? ` · ${preview(value.reason, 100)}` : ''}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.loop,
          bold: value.action === 'break',
        }],
      };
    }
    case 'loop-exit':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⇥ loop exit · ${stringValue(value.loopId, nodeId)} · ${stringValue(value.exitLabel, stringValue(value.exitId, stringValue(value.outcome, '?')))} · ${numberValue(value.completedIterations)} iterations${duration(value.elapsedMs)} · ${preview(value.reason, 100)}${detailHint(seq)}`,
          color: value.outcome === 'error' ? TUI_STAGE_COLORS.error : value.outcome === 'exhausted' ? TUI_STAGE_COLORS.comparison : TUI_STAGE_COLORS.output,
          bold: true,
        }],
      };
    case 'memory-recall': {
      const confidence = Math.round(numberValue(value.confidence) * 100);
      const preferred = stringValue(value.preferredModel);
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ◌ memory recall · ${numberValue(value.entries)} record${numberValue(value.entries) === 1 ? '' : 's'} · ${preferred ? `fit ${preferred} at ${confidence}%` : 'no established fit'} · ${value.comparisonRecommended === true ? 'comparison recommended' : 'existing evidence sufficient'}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.memory,
        }],
      };
    }
    case 'model-experiment': {
      const action = stringValue(value.action, 'skip');
      const candidates = Array.isArray(value.candidates)
        ? value.candidates.filter((item): item is string => typeof item === 'string').join(' ↔ ')
        : '';
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ⇄ COMPARE:${stringValue(value.stage, 'execute').toUpperCase()} · ${action} · information value ${Math.round(numberValue(value.value) * 100)}%${candidates ? ` · ${candidates}` : ''} · ${preview(value.reason, 150)}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.comparison,
          bold: action === 'run',
        }],
      };
    }
    case 'knowledge-written': {
      const count = numberValue(value.occurrenceCount);
      const success = typeof value.successRate === 'number'
        ? ` · success ${Math.round(value.successRate * 100)}%`
        : '';
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ✎ memory ${stringValue(value.action, 'created')} · ${stringValue(value.title, stringValue(value.entryId, '?'))}${count ? ` · ${count} occurrence${count === 1 ? '' : 's'}` : ''}${success}${value.addendumAdded === true ? ' · addendum' : ''}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.plan,
        }],
      };
    }
    case 'reflection':
      return {
        flushLive: true,
        lines: [{
          text: `[${seq}] ✧ reflection · ${stringValue(value.action, 'skip')} · ${numberValue(value.observations)} observations → ${numberValue(value.entries)} entries · ${preview(value.reason, 160)}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.reflection,
        }],
      };
    case 'adaptive-decision': {
      const stageName = stringValue(value.stage, 'adaptive');
      const stage = adaptiveStage(stageName);
      const selected = recordOf(value.selected);
      const selectedProvider = stringValue(selected.provider);
      const selectedModel = stringValue(selected.model);
      const selectedEffort = stringValue(selected.effort);
      const selectedText = selectedProvider
        ? `${selectedProvider}/${selectedModel || '?'}${selectedEffort ? ` · reasoning ${selectedEffort}` : ''}${typeof selected.score === 'number' ? ` · score ${selected.score}` : ''}`
        : 'no model selected';
      const modelReasons = Array.isArray(selected.reasons)
        ? selected.reasons.filter((item): item is string => typeof item === 'string').join('; ')
        : '';
      const effortReason = stringValue(selected.effortReason);
      const alternatives = Array.isArray(value.alternatives)
        ? value.alternatives.map((item) => {
            const choice = recordOf(item);
            return `${stringValue(choice.provider, '?')}/${stringValue(choice.model, '?')}${stringValue(choice.effort) ? `:${stringValue(choice.effort)}` : ''}${typeof choice.score === 'number' ? ` (${choice.score})` : ''}`;
          }).join(', ')
        : '';
      const lines: TuiEventLine[] = [{
        text: `[${seq}] ✦ ${stage.label}${numberValue(value.wave) ? ` · wave ${numberValue(value.wave)}` : ''}${value.parallel === true ? ' · parallel' : ''} · ${selectedText}${detailHint(seq)}`,
        color: stage.color,
        bold: true,
      }];
      if (modelReasons || stringValue(value.reason)) {
        lines.push({
          text: `    why this model: ${preview(modelReasons || value.reason, 210)}`,
          color: stage.color,
          dimColor: true,
        });
      }
      if (effortReason) {
        lines.push({
          text: `    why this reasoning: ${preview(effortReason, 205)}`,
          color: stage.color,
          dimColor: true,
        });
      }
      if (alternatives) {
        lines.push({
          text: `    alternatives: ${preview(alternatives, 210)}`,
          color: stage.color,
          dimColor: true,
        });
      }
      return {
        flushLive: true,
        liveNode: nodeId,
        liveColor: stage.color,
        lines,
      };
    }
    case 'node-end': {
      const status = stringValue(value.status, 'error');
      const mark = status === 'ok' ? '✓' : status === 'limit' ? '⚠ LIMIT' : '✗ ERROR';
      return {
        flushLive: true,
        liveNode: null,
        lines: [{
          text: `${mark} node ${nodeId}${duration(value.durationMs)} ${usageSummary(value.usage as Usage | undefined)}${stringValue(value.error) ? ` · ${stringValue(value.error)}` : ''}`.trimEnd(),
          color: statusColor(status),
        }],
      };
    }
    case 'failover':
      return {
        flushLive: true,
        lines: [{
          text: `*** ${stringValue(value.reason) === 'limit' ? 'LIMIT' : 'ERROR'} · ${stringValue(value.fromNodeId, '?')} → ${stringValue(value.toNodeId, '?')} ***`,
          color: TUI_STAGE_COLORS.comparison,
          bold: true,
        }],
      };
    case 'run-end': {
      const status = stringValue(value.status, 'error');
      return {
        flushLive: true,
        liveNode: null,
        terminal: true,
        lines: [
          {
            text: `── task turn ${status} ${usageSummary(value.totalUsage as Usage | undefined)} · seq ${seq} ──`,
            color: statusColor(status),
            bold: true,
          },
          ...(status !== 'ok' && stringValue(value.finalOutput)
            ? [{ text: stringValue(value.finalOutput), color: statusColor(status) }]
            : []),
        ],
      };
    }
    default:
      return {
        lines: [{
          text: `[${seq}] ${event.type} · ${preview(envelope.payload, 190) || '(empty payload)'}${detailHint(seq)}`,
          color: TUI_STAGE_COLORS.muted,
          dimColor: true,
        }],
      };
  }
}

export function expandedEventText(envelope: TaskEventEnvelope): string {
  // Compact timeline cards are projections; /event is the lossless wire view.
  return safeJson(envelope, 2);
}
