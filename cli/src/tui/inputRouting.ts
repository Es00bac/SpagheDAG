export type TaskCtrlCDecision =
  | { action: 'exit' }
  | { action: 'stop'; taskId: string; nextInterruptAt: number };

/** Decide Ctrl-C only after the attached-PTY modal boundary has consumed its input. */
export function routeTaskCtrlC(
  running: boolean,
  taskId: string | null,
  now: number,
  lastInterruptAt: number,
): TaskCtrlCDecision {
  if (!running || !taskId || now - lastInterruptAt < 1_500) return { action: 'exit' };
  return { action: 'stop', taskId, nextInterruptAt: now };
}

export type TuiCtrlCDecision =
  | { action: 'close-picker' }
  | { action: 'preserve-composer' }
  | TaskCtrlCDecision;

/** Priority after the foreground PTY boundary: picker/composer, active turn, exit. */
export function routeTuiCtrlC(
  context: {
    pickerOpen: boolean;
    composerOpen: boolean;
    running: boolean;
    taskId: string | null;
  },
  now: number,
  lastInterruptAt: number,
): TuiCtrlCDecision {
  if (context.pickerOpen) return { action: 'close-picker' };
  if (context.composerOpen) return { action: 'preserve-composer' };
  return routeTaskCtrlC(context.running, context.taskId, now, lastInterruptAt);
}

export interface ApprovalQuickSelectRequest {
  requestId: string;
  options: ReadonlyArray<{ optionId: string; name: string }>;
}

export type ApprovalQuickSelectDecision =
  | { action: 'resolve'; requestId: string; optionId: string; optionName: string }
  | { action: 'unavailable'; optionCount: number }
  | { action: 'ignore' };

/**
 * Numbered approval quick-select. A bare digit 1..9 with an empty composer
 * resolves the OLDEST pending request (FIFO, matching the visible legend);
 * anything else leaves the key alone so prompts can still start with digits
 * whenever no approval is pending or the composer already holds text.
 * `/approve <request-id> <option-id>` remains the scriptable path and the only
 * way to reach a non-oldest request or options beyond 9.
 */
export function routeApprovalQuickSelect(
  ch: string,
  approvals: ReadonlyArray<ApprovalQuickSelectRequest>,
  composerEmpty: boolean,
): ApprovalQuickSelectDecision {
  if (!composerEmpty || approvals.length === 0 || !/^[1-9]$/.test(ch)) return { action: 'ignore' };
  const oldest = approvals[0]!;
  const option = oldest.options[Number(ch) - 1];
  if (!option) return { action: 'unavailable', optionCount: oldest.options.length };
  return {
    action: 'resolve',
    requestId: oldest.requestId,
    optionId: option.optionId,
    optionName: option.name,
  };
}
