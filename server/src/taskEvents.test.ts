import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { WebSocket } from "ws";
import { DurableStore } from "./durableStore.js";
import { attachTaskEventStream, parseEventSequence, parseFollow } from "./taskEventStream.js";
import type { Graph, RunRecord, TaskEventEnvelope, WsEvent } from "./types.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const graph: Graph = { id: "test", name: "Test", nodes: [], edges: [] };

test("event drill-down sequence accepts only positive safe canonical integers", () => {
  assert.equal(parseEventSequence("1"), 1);
  assert.equal(parseEventSequence(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  for (const invalid of ["", "0", "-1", "01", "1.0", "1e2", String(Number.MAX_SAFE_INTEGER + 1)]) {
    assert.equal(parseEventSequence(invalid), undefined);
  }
});

function runRecord(id: string): RunRecord {
  return {
    id,
    graphId: graph.id,
    graph,
    prompt: "test task events",
    status: "running",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 1,
  };
}

function eventSet(): WsEvent[] {
  return [
    { type: "node-start", nodeId: "agent", ts: 10 },
    {
      type: "agent-turn-start",
      nodeId: "agent",
      prompt: "initial",
      continued: false,
      ts: 11,
    },
    { type: "text", nodeId: "agent", delta: "one" },
    {
      type: "agent-turn-start",
      nodeId: "agent",
      prompt: "continue",
      continued: true,
      ts: 12,
    },
    { type: "text", nodeId: "agent", delta: "two" },
  ];
}

test("v1 task envelopes are monotonic, linked, turn-aware, and raw-compatible", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-task-events-"));
  const database = path.join(directory, "state.sqlite");
  const taskId = "task-envelope";
  const rawEvents = eventSet();
  const runEnd: WsEvent = {
    type: "run-end",
    status: "ok",
    finalOutput: "done",
    totalUsage: { inputTokens: 2, outputTokens: 3 },
  };
  const store = new DurableStore(database);
  let beforeReopen: TaskEventEnvelope[];
  try {
    for (const event of rawEvents) store.appendTaskEvent(taskId, event);
    assert.equal(store.appendRunEvent(taskId, runEnd), 6);

    beforeReopen = store.listTaskEvents(taskId);
    assert.deepEqual(beforeReopen.map((event) => event.seq), [1, 2, 3, 4, 5, 6]);
    assert.equal(new Set(beforeReopen.map((event) => event.eventId)).size, 6);
    for (const event of beforeReopen) {
      assert.match(event.eventId, UUID);
      assert.match(event.turnId, UUID);
      assert.equal(event.protocol, "spaghedag.task-events");
      assert.equal(event.version, 1);
      assert.equal(event.taskId, taskId);
      assert.equal(event.type, event.payload.type);
      assert.equal(event.schema, `spaghedag.task-events/${event.type}@1`);
      assert.equal(new Date(event.timestamp).toISOString(), event.timestamp);
    }
    assert.equal(beforeReopen[0]?.parentEventId, null);
    for (let index = 1; index < beforeReopen.length; index += 1) {
      assert.equal(beforeReopen[index]?.parentEventId, beforeReopen[index - 1]?.eventId);
    }
    assert.equal(beforeReopen[0]?.turnId, beforeReopen[1]?.turnId);
    assert.equal(beforeReopen[1]?.turnId, beforeReopen[2]?.turnId);
    assert.notEqual(beforeReopen[2]?.turnId, beforeReopen[3]?.turnId);
    assert.equal(beforeReopen[3]?.turnId, beforeReopen[4]?.turnId);
    assert.equal(beforeReopen[4]?.turnId, beforeReopen[5]?.turnId);

    assert.deepEqual(store.listTaskEvents(taskId, 3).map((event) => event.seq), [4, 5, 6]);
    assert.deepEqual(store.getTaskEvent(taskId, 4), beforeReopen[3]);
    assert.equal(store.getTaskEvent(taskId, 99), undefined);
    assert.deepEqual(store.listRunEvents(taskId), [...rawEvents, runEnd]);
    assert.deepEqual(beforeReopen[5]?.payload, { ...runEnd, lastSettledSeq: 6 });
    assert.equal("lastSettledSeq" in runEnd, false);
    assert.equal("lastSettledSeq" in (store.listRunEvents(taskId)[5] ?? {}), false);
  } finally {
    store.close();
  }

  const reopened = new DurableStore(database);
  try {
    assert.deepEqual(reopened.listTaskEvents(taskId), beforeReopen!);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an explicit continued-turn boundary applies before agent start and survives reopen", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-task-turn-boundary-"));
  const database = path.join(directory, "state.sqlite");
  const taskId = "task-explicit-turn-boundary";
  const continuedTurnId = randomUUID();
  const store = new DurableStore(database);
  let beforeReopen: TaskEventEnvelope[];
  try {
    const initial = store.appendTaskEvent(taskId, {
      type: "agent-turn-start",
      nodeId: "agent",
      prompt: "initial",
      continued: false,
      ts: 10,
    });
    const prepared = store.appendTaskEvent(taskId, {
      type: "text",
      nodeId: "agent",
      delta: "continuation admitted",
    }, continuedTurnId);
    const continuedStart = store.appendTaskEvent(taskId, {
      type: "agent-turn-start",
      nodeId: "agent",
      prompt: "continue",
      continued: true,
      ts: 11,
    }, continuedTurnId);
    const completed = store.appendTaskEvent(taskId, {
      type: "text",
      nodeId: "agent",
      delta: "continuation completed",
    }, continuedTurnId);

    assert.notEqual(initial.turnId, continuedTurnId);
    assert.equal(prepared.turnId, continuedTurnId);
    assert.equal(continuedStart.turnId, continuedTurnId);
    assert.equal(completed.turnId, continuedTurnId);
    beforeReopen = store.listTaskEvents(taskId);
  } finally {
    store.close();
  }

  const reopened = new DurableStore(database);
  try {
    assert.deepEqual(reopened.listTaskEvents(taskId), beforeReopen!);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy run_events rows receive stable envelope metadata on migration", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-task-events-migration-"));
  const database = path.join(directory, "state.sqlite");
  const taskId = "legacy-task";
  const rawEvents = eventSet();
  const legacy = new DatabaseSync(database);
  legacy.exec(`
    CREATE TABLE run_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      ts INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      UNIQUE(run_id, seq)
    )
  `);
  const insert = legacy.prepare(`
    INSERT INTO run_events(run_id, seq, ts, event_type, payload_json)
    VALUES (?, ?, ?, ?, ?)
  `);
  rawEvents.forEach((event, index) => {
    insert.run(taskId, index + 1, 1_700_000_000_000 + index, event.type, JSON.stringify(event));
  });
  legacy.close();

  const migrated = new DurableStore(database);
  let firstRead: TaskEventEnvelope[];
  try {
    firstRead = migrated.listTaskEvents(taskId);
    assert.deepEqual(migrated.listRunEvents(taskId), rawEvents);
    assert.deepEqual(firstRead.map((event) => event.seq), [1, 2, 3, 4, 5]);
    for (const event of firstRead) {
      assert.match(event.eventId, UUID);
      assert.match(event.turnId, UUID);
    }
    assert.equal(firstRead[0]?.turnId, firstRead[1]?.turnId);
    assert.equal(firstRead[1]?.turnId, firstRead[2]?.turnId);
    assert.notEqual(firstRead[2]?.turnId, firstRead[3]?.turnId);
    assert.equal(firstRead[3]?.turnId, firstRead[4]?.turnId);
    for (let index = 1; index < firstRead.length; index += 1) {
      assert.equal(firstRead[index]?.parentEventId, firstRead[index - 1]?.eventId);
    }
  } finally {
    migrated.close();
  }

  const reopened = new DurableStore(database);
  try {
    assert.deepEqual(reopened.listTaskEvents(taskId), firstRead!);
    const appended = reopened.appendTaskEvent(taskId, { type: "text", nodeId: "agent", delta: "three" });
    assert.equal(appended.seq, 6);
    assert.equal(appended.turnId, firstRead![4]?.turnId);
    assert.equal(appended.parentEventId, firstRead![4]?.eventId);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

class FakeSocket {
  readonly OPEN = 1;
  readyState = this.OPEN;
  readonly sent: unknown[] = [];
  closed = false;
  private closeListener?: () => void;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as unknown);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.closeListener?.();
  }

  on(event: string, listener: () => void): this {
    if (event === "close") this.closeListener = listener;
    return this;
  }
}

test("task event stream crosses snapshot without gaps and remains open across run-end", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-task-stream-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = "stream-task";
  const run = runRecord(taskId);
  const socket = new FakeSocket();
  let liveListener: ((event: TaskEventEnvelope) => void) | undefined;
  let unsubscribed = false;
  try {
    store.appendTaskEvent(taskId, { type: "text", nodeId: "agent", delta: "one" });
    store.appendTaskEvent(taskId, { type: "text", nodeId: "agent", delta: "two" });

    attachTaskEventStream(socket as unknown as WebSocket, taskId, "1", true, {
      getTask: () => run,
      subscribe: (_id, listener) => {
        liveListener = listener;
        return () => {
          unsubscribed = true;
        };
      },
      listTaskEvents: (id, afterSeq) => {
        assert.ok(liveListener, "live subscription must be installed before the snapshot");
        const raw: WsEvent = { type: "text", nodeId: "agent", delta: "during-snapshot" };
        const envelope = store.appendTaskEvent(id, raw);
        liveListener(envelope);
        return store.listTaskEvents(id, afterSeq);
      },
    });

    assert.deepEqual(
      (socket.sent as TaskEventEnvelope[]).map((event) => event.seq),
      [2, 3],
    );
    const raw: WsEvent = { type: "text", nodeId: "agent", delta: "live" };
    const envelope = store.appendTaskEvent(taskId, raw);
    assert.ok(liveListener);
    liveListener(envelope);
    assert.deepEqual(
      (socket.sent as TaskEventEnvelope[]).map((event) => event.seq),
      [2, 3, 4],
    );
    assert.equal(socket.closed, false);
    const terminal: WsEvent = {
      type: "run-end",
      status: "ok",
      finalOutput: "done",
      totalUsage: { inputTokens: 1, outputTokens: 1 },
    };
    const terminalEnvelope = store.appendTaskEvent(taskId, terminal);
    liveListener(terminalEnvelope);
    assert.deepEqual(
      (socket.sent as TaskEventEnvelope[]).map((event) => event.seq),
      [2, 3, 4, 5],
    );
    assert.equal(socket.closed, false);
    assert.equal(unsubscribed, false);
    socket.close();
    assert.equal(unsubscribed, true);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("finite task event replay subscribes first, sends the exact snapshot, then closes", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-task-stream-snapshot-"));
  const store = new DurableStore(path.join(directory, "state.sqlite"));
  const taskId = "snapshot-task";
  const socket = new FakeSocket();
  let unsubscribed = false;
  try {
    store.appendTaskEvent(taskId, { type: "text", nodeId: "agent", delta: "one" });
    store.appendTaskEvent(taskId, { type: "text", nodeId: "agent", delta: "two" });
    attachTaskEventStream(socket as unknown as WebSocket, taskId, "1", false, {
      getTask: () => runRecord(taskId),
      listTaskEvents: (id, afterSeq) => store.listTaskEvents(id, afterSeq),
      subscribe: () => () => {
        unsubscribed = true;
      },
    });
    assert.deepEqual((socket.sent as TaskEventEnvelope[]).map((event) => event.seq), [2]);
    assert.equal(socket.closed, true);
    assert.equal(unsubscribed, true);
    assert.equal(parseFollow("false"), false);
    assert.equal(parseFollow(undefined), true);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
