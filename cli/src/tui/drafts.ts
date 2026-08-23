import type { StagedExtension } from '../extensions.js';
import type { ReferenceDraft } from '../references.js';
import type { McpSelection, PluginSelection } from '../types.js';

export interface LockedSteerDraft {
  commandId: string;
  taskId: string;
  turnId: string;
  nodeId: string;
  prompt: string;
}

export interface ComposerDraft {
  input: string;
  composeLines: string[] | null;
  references: ReferenceDraft[];
  extensions: StagedExtension[];
  implicitSkills: 'allow' | 'deny';
  implicitSkillsTouched: boolean;
  /** Next-task-only selection; task continuation uses its immutable snapshot. */
  mcpSelection?: McpSelection;
  /** Next-task-only plugin selection; task continuation uses its immutable snapshot. */
  pluginSelection?: PluginSelection;
  /** Exact task.start command identity retained after an ambiguous plugin-bound dispatch. */
  lockedPluginStartCommandId?: string;
  /** Exact non-repeatable steer envelope retained for GET-only reconciliation. */
  lockedSteer?: LockedSteerDraft;
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = {
  input: '',
  composeLines: null,
  references: [],
  extensions: [],
  implicitSkills: 'allow',
  implicitSkillsTouched: false,
};

export function composerScopeKey(scope: {
  taskId?: string;
  projectId?: string;
  cwd?: string;
}): string {
  if (scope.taskId) return `task:${scope.taskId}`;
  if (scope.cwd) return `next:cwd:${scope.cwd}`;
  if (scope.projectId) return `next:project:${scope.projectId}`;
  return 'next:unbound';
}

function copyDraft(draft: ComposerDraft): ComposerDraft {
  return {
    input: draft.input,
    composeLines: draft.composeLines ? [...draft.composeLines] : null,
    references: draft.references.map((item) => ({ ...item })),
    extensions: draft.extensions.map((item) => ({ ...item })),
    implicitSkills: draft.implicitSkills,
    implicitSkillsTouched: draft.implicitSkillsTouched,
    ...(draft.mcpSelection ? {
      mcpSelection: {
        ...draft.mcpSelection,
        ...(draft.mcpSelection.serverIds ? { serverIds: [...draft.mcpSelection.serverIds] } : {}),
      },
    } : {}),
    ...(draft.pluginSelection ? {
      pluginSelection: {
        ...draft.pluginSelection,
        ...(draft.pluginSelection.mode === 'explicit'
          ? { pluginIds: [...draft.pluginSelection.pluginIds] }
          : {}),
      },
    } : {}),
    ...(draft.lockedPluginStartCommandId
      ? { lockedPluginStartCommandId: draft.lockedPluginStartCommandId }
      : {}),
    ...(draft.lockedSteer ? { lockedSteer: { ...draft.lockedSteer } } : {}),
  };
}

/** In-memory task/workspace draft ledger. Nothing crosses a scope boundary implicitly. */
export class ComposerDraftStore {
  private readonly drafts = new Map<string, ComposerDraft>();

  save(scope: string, draft: ComposerDraft): void {
    this.drafts.set(scope, copyDraft(draft));
  }

  load(scope: string): ComposerDraft {
    return copyDraft(this.drafts.get(scope) ?? EMPTY_COMPOSER_DRAFT);
  }

  switch(currentScope: string, current: ComposerDraft, nextScope: string): ComposerDraft {
    this.save(currentScope, current);
    return this.load(nextScope);
  }
}
