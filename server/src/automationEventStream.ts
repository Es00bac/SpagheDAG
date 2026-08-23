import type { AutomationEventEnvelope } from "./types.js";

export interface AutomationEventStreamSink {
  send(event: AutomationEventEnvelope): void;
  close(): void;
  onClose(listener: () => void): void;
}

export interface AutomationEventStreamDependencies {
  list(
    automationId: string | undefined,
    after: number,
    limit: number,
  ): AutomationEventEnvelope[];
  subscribe(
    automationId: string | undefined,
    listener: (event: AutomationEventEnvelope) => void,
  ): () => void;
}

/**
 * Subscribe-first exact replay with constant-space de-duplication. Global
 * cursors and per-automation seqs are strictly monotonic, so a replay
 * high-water is sufficient even when the durable history is unbounded.
 */
export function streamAutomationEvents(
  sink: AutomationEventStreamSink,
  input: {
    automationId?: string;
    after: number;
    follow: boolean;
  },
  dependencies: AutomationEventStreamDependencies,
): void {
  let replaying = true;
  const pending: AutomationEventEnvelope[] = [];
  const unsubscribe = dependencies.subscribe(input.automationId, (event) => {
    if (replaying) pending.push(event);
    else sink.send(event);
  });
  let cursor = input.after;
  for (;;) {
    const page = dependencies.list(input.automationId, cursor, 1_000);
    if (page.length === 0) break;
    for (const event of page) sink.send(event);
    cursor = input.automationId ? page.at(-1)!.seq : page.at(-1)!.cursor;
    if (page.length < 1_000) break;
  }
  replaying = false;
  for (const event of pending) {
    const position = input.automationId ? event.seq : event.cursor;
    if (position > cursor) sink.send(event);
  }
  if (!input.follow) {
    unsubscribe();
    sink.close();
    return;
  }
  sink.onClose(unsubscribe);
}
