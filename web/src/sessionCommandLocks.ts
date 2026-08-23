import type { TaskCommandIntent } from "./types";

export type SessionLifecycleIntent = "goal.set" | "goal.update" | "task.fork" | "context.compact" | "task.stop";

export interface SessionCommandLock {
  taskId: string;
  commandId: string;
  intentType: SessionLifecycleIntent;
}

export type SessionCommandLockState = Record<string, Record<string, SessionCommandLock>>;

export function isSessionLifecycleIntent(value: TaskCommandIntent["type"] | string | undefined): value is SessionLifecycleIntent {
  return value === "goal.set" || value === "goal.update" || value === "task.fork" || value === "context.compact" || value === "task.stop";
}

export function rememberSessionCommandLock(
  state: SessionCommandLockState,
  lock: SessionCommandLock,
): SessionCommandLockState {
  return {
    ...state,
    [lock.taskId]: {
      ...(state[lock.taskId] ?? {}),
      [lock.commandId]: lock,
    },
  };
}

export function clearSessionCommandLock(
  state: SessionCommandLockState,
  taskId: string,
  commandId: string,
): SessionCommandLockState {
  const taskLocks = state[taskId];
  if (!taskLocks?.[commandId]) return state;
  const remaining = { ...taskLocks };
  delete remaining[commandId];
  const next = { ...state };
  if (Object.keys(remaining).length) next[taskId] = remaining;
  else delete next[taskId];
  return next;
}

export function locksForTask(state: SessionCommandLockState, taskId: string | null): SessionCommandLock[] {
  if (!taskId) return [];
  return Object.values(state[taskId] ?? {}).sort((left, right) => left.commandId.localeCompare(right.commandId));
}
