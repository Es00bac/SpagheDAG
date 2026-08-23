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
