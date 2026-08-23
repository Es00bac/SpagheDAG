import {
  TASK_EVENT_PROTOCOL,
  TASK_EVENT_VERSION,
  type TaskEventEnvelope,
} from "./types";

export type RawTaskEvent = Record<string, unknown> & { type: string };

export interface TaskEventMerge<TEvent extends { type: string }> {
  events: TEvent[];
  acceptedSeq: number;
  appended: number;
}

export interface TaskEventEnvelopeMerge {
  envelopes: TaskEventEnvelope<RawTaskEvent>[];
  acceptedSeq: number;
  appended: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isIsoTimestamp(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value))
  );
}

function invalid(reason: string): never {
  throw new Error(`Invalid task event envelope: ${reason}`);
}

/**
 * Validate the stable transport fields without restricting event names or
 * payload extensions. Unknown raw event types remain available to the view
 * reducer, which intentionally ignores event types it does not yet render.
 */
export function parseTaskEventEnvelope(
  value: unknown,
  expectedTaskId: string,
): TaskEventEnvelope<RawTaskEvent> {
  if (!isRecord(value)) invalid("expected a JSON object");
  if (value.protocol !== TASK_EVENT_PROTOCOL) {
    invalid(`unsupported protocol ${JSON.stringify(value.protocol)}`);
  }
  if (value.version !== TASK_EVENT_VERSION) {
    invalid(`unsupported protocol version ${JSON.stringify(value.version)}`);
  }
  if (!nonEmptyString(value.eventId)) invalid("eventId must be a non-empty string");
  if (!nonEmptyString(value.taskId)) invalid("taskId must be a non-empty string");
  if (value.taskId !== expectedTaskId) {
    invalid(`taskId ${JSON.stringify(value.taskId)} does not match the selected task`);
  }
  if (!nonEmptyString(value.turnId)) invalid("turnId must be a non-empty string");
  if (!(value.parentEventId === null || nonEmptyString(value.parentEventId))) {
    invalid("parentEventId must be a non-empty string or null");
  }
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 1) {
    invalid("seq must be a positive safe integer");
  }
  if (!nonEmptyString(value.timestamp) || !isIsoTimestamp(value.timestamp)) {
    invalid("timestamp must be an ISO-8601 date-time string");
  }
  if (!nonEmptyString(value.type)) invalid("type must be a non-empty string");
  if (!isRecord(value.payload) || !nonEmptyString(value.payload.type)) {
    invalid("payload must be an event object with a non-empty type");
  }
  if (value.payload.type !== value.type) {
    invalid("payload type does not match envelope type");
  }
  const expectedSchema = `${TASK_EVENT_PROTOCOL}/${value.type}@${TASK_EVENT_VERSION}`;
  if (value.schema !== expectedSchema) {
    invalid(`schema must be ${JSON.stringify(expectedSchema)}`);
  }

  return value as unknown as TaskEventEnvelope<RawTaskEvent>;
}

/**
 * Merge a durable v1 suffix by task-local sequence. Already accepted replay
 * frames are ignored, a forward gap fails closed, and unknown payload types
 * remain intact for future view projections.
 */
export function mergeTaskEventEnvelopes<TEvent extends { type: string }>(
  current: TEvent[],
  acceptedSeq: number,
  envelopes: TaskEventEnvelope<RawTaskEvent>[],
): TaskEventMerge<TEvent> {
  if (!Number.isSafeInteger(acceptedSeq) || acceptedSeq < 0) {
    throw new Error("Cannot merge task events from an invalid sequence cursor.");
  }
  const events = [...current];
  let cursor = acceptedSeq;
  let appended = 0;
  for (const envelope of envelopes) {
    if (envelope.seq <= cursor) continue;
    if (envelope.seq !== cursor + 1) {
      throw new Error(`Durable task event gap: expected sequence ${cursor + 1}, received ${envelope.seq}.`);
    }
    events.push(envelope.payload as unknown as TEvent);
    cursor = envelope.seq;
    appended += 1;
  }
  return { events, acceptedSeq: cursor, appended };
}

/**
 * Preserve the complete v1 identity ledger alongside the legacy payload
 * projection. Control operations must target durable turn IDs from these
 * envelopes or from the task-control view, never an inferred "latest" turn.
 */
export function mergeTaskEventEnvelopeLedger(
  current: TaskEventEnvelope<RawTaskEvent>[],
  envelopes: TaskEventEnvelope<RawTaskEvent>[],
): TaskEventEnvelopeMerge {
  const merged = [...current];
  let cursor = merged.at(-1)?.seq ?? 0;
  let appended = 0;
  for (const envelope of envelopes) {
    if (envelope.seq <= cursor) continue;
    if (envelope.seq !== cursor + 1) {
      throw new Error(`Durable task event gap: expected sequence ${cursor + 1}, received ${envelope.seq}.`);
    }
    merged.push(envelope);
    cursor = envelope.seq;
    appended += 1;
  }
  return { envelopes: merged, acceptedSeq: cursor, appended };
}
