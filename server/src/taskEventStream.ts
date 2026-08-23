import type { WebSocket } from "ws";
import type { RunRecord, TaskEventEnvelope } from "./types.js";

export interface TaskEventStreamDependencies {
  getTask(taskId: string): RunRecord | undefined;
  listTaskEvents(taskId: string, afterSeq: number): TaskEventEnvelope[];
  subscribe(taskId: string, listener: (event: TaskEventEnvelope) => void): () => void;
}

export function parseAfterSeq(value: string | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function parseEventSequence(value: string): number | undefined {
  if (!/^[1-9]\d*$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function parseFollow(value: string | undefined): boolean {
  return value !== "false";
}

/**
 * Cross a task event stream from a durable snapshot into live delivery.
 * Subscription happens first; sequence de-duplication then makes an event
 * observed by both the snapshot and the live buffer appear exactly once.
 */
export function attachTaskEventStream(
  socket: WebSocket,
  taskId: string,
  afterSeq: string | undefined,
  follow: boolean,
  dependencies: TaskEventStreamDependencies,
): void {
  const send = (value: unknown): void => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(value));
  };
  const persisted = dependencies.getTask(taskId);
  if (!persisted) {
    send({ type: "error", message: "task not found" });
    socket.close();
    return;
  }

  const cursor = parseAfterSeq(afterSeq);
  let highWaterSeq = cursor;
  const publish = (event: TaskEventEnvelope): void => {
    if (event.seq <= highWaterSeq) return;
    highWaterSeq = event.seq;
    send(event);
  };
  let replaying = true;
  const pending: TaskEventEnvelope[] = [];
  let unsubscribe: () => void = () => undefined;
  unsubscribe = dependencies.subscribe(taskId, (envelope) => {
    if (replaying) {
      pending.push(envelope);
      return;
    }
    publish(envelope);
  });

  const snapshot = dependencies.listTaskEvents(taskId, cursor);
  for (const event of snapshot) publish(event);
  replaying = false;
  for (const event of pending) publish(event);

  if (!follow) {
    unsubscribe();
    socket.close();
    return;
  }
  socket.on("close", unsubscribe);
}
