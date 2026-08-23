import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { taskStartIntent } from "../src/api";
import { ComposerModeRow, JumpToLatestPill } from "../src/components/TaskOutcomeCards";
import { applyGraphPosture } from "../src/graphPostures";
import { shouldStickToBottom, STICK_TO_BOTTOM_THRESHOLD_PX } from "../src/runView";
import type { Graph, GraphPosture } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

test("shouldStickToBottom treats the threshold band as stuck and everything above as detached", () => {
  // Fully at the bottom.
  assert.equal(shouldStickToBottom(600, 1000, 400), true);
  // Just inside the default 40px band.
  assert.equal(shouldStickToBottom(561, 1000, 400), true);
  // Just beyond it.
  assert.equal(shouldStickToBottom(559, 1000, 400), false);
  assert.equal(shouldStickToBottom(0, 10_000, 400), false);
  // Custom thresholds.
  assert.equal(shouldStickToBottom(500, 1000, 400, 120), true);
  assert.equal(shouldStickToBottom(400, 1000, 400, 120), false);
  // Degenerate empty scroller still counts as stuck.
  assert.equal(shouldStickToBottom(0, 400, 400), true);
  assert.equal(STICK_TO_BOTTOM_THRESHOLD_PX, 40);
});

function JumpPill(unseenCount: number): string {
  return renderToStaticMarkup(React.createElement(JumpToLatestPill, { unseenCount, onJump: () => undefined }));
}

test("the jump pill reports how many cards were appended while detached", () => {
  const withNew = JumpPill(7);
  assert.match(withNew, /Jump to latest · 7 new/);
  assert.match(withNew, /aria-label="Jump to latest, 7 new cards"/);
  const withoutNew = JumpPill(0);
  assert.match(withoutNew, /Jump to latest/);
  assert.doesNotMatch(withoutNew, /new/);
});

const POSTURES: GraphPosture[] = [
  { id: "swift", label: "Swift", description: "Fewer escalations.", patches: [] },
  { id: "deep", label: "Deep", description: "Stricter thresholds.", patches: [] },
];

function modeRowMarkup(props: Partial<Parameters<typeof ComposerModeRow>[0]> = {}): string {
  return renderToStaticMarkup(React.createElement(ComposerModeRow, {
    flows: [{ id: "balanced-production", name: "Balanced Delivery" }],
    selectedFlowId: "balanced-production",
    onSelectFlow: () => undefined,
    postures: POSTURES,
    selectedPostureId: "deep",
    onSelectPosture: () => undefined,
    permissionMode: "ask",
    onPermissionChange: () => undefined,
    ...props,
  }));
}

test("the posture dropdown appears only for flows that declare postures", () => {
  assert.match(modeRowMarkup(), /Deep/, "declared postures are listed");
  assert.doesNotMatch(modeRowMarkup({ postures: [] }), /reasoning posture/i, "no posture control without declared postures");
  assert.match(modeRowMarkup({ postures: [] }), /Balanced Delivery/);
});

test("the permission dropdown offers all four harness modes with warning styling on full access", () => {
  const markup = modeRowMarkup();
  assert.match(markup, /Plan · read-only, no file changes/);
  assert.match(markup, /Ask before changes/);
  assert.match(markup, /Auto · approve safe, escalate risky/);
  assert.match(markup, /Full access · fewer confirmations/);
  assert.doesNotMatch(markup, /full-access/, "ask has no warning styling");
  assert.match(modeRowMarkup({ permissionMode: "full" }), /composer-permission-select full-access/);
});

const graphWithPosture: Graph = {
  id: "fixture-flow",
  name: "Fixture flow",
  nodes: [
    { id: "in", type: "input", label: "Task", config: {}, position: { x: 0, y: 0 } },
    {
      id: "work",
      type: "adaptive",
      label: "Work",
      config: {
        maxParallel: 2,
        modelExperiment: { mode: "never", stage: "execute" },
      },
      position: { x: 0, y: 0 },
    },
    { id: "out", type: "output", label: "Done", config: {}, position: { x: 0, y: 0 } },
  ],
  edges: [
    { id: "e1", from: "in", to: "work", kind: "success", channel: "control", dataType: "control" },
    { id: "e2", from: "work", to: "out", kind: "success", channel: "control", dataType: "control" },
  ],
  postures: [
    {
      id: "deep",
      label: "Deep",
      patches: [
        { nodeId: "work", config: { maxParallel: 3, "modelExperiment.minValue": 0.55 } },
      ],
    },
  ],
};

test("the client posture application merges nested keys and refuses unknown postures", () => {
  const patched = applyGraphPosture(graphWithPosture, "deep")!;
  const work = patched.nodes.find((node) => node.id === "work")!;
  assert.equal(work.config.maxParallel, 3);
  assert.deepEqual(
    work.config.modelExperiment,
    { mode: "never", stage: "execute", minValue: 0.55 },
    "nested merge preserves sibling keys",
  );
  assert.equal(graphWithPosture.nodes.find((node) => node.id === "work")?.config.maxParallel, 2, "input untouched");
  assert.throws(() => applyGraphPosture(graphWithPosture, "phantom"), /unknown posture/);
});

test("the run-start payload carries the patched graph, posture id, and permission mode", () => {
  const patched = applyGraphPosture(graphWithPosture, "deep");
  const intent = taskStartIntent({
    graph: patched,
    prompt: "Ship it",
    projectId: "project-1",
    permissionMode: "auto",
    postureId: "deep",
  });
  assert.equal(intent.type, "task.start");
  assert.equal(intent.permissionMode, "auto");
  assert.equal(intent.postureId, "deep");
  assert.equal(
    intent.graph?.nodes.find((node) => node.id === "work")?.config.maxParallel,
    3,
    "the sent graph is the postured graph",
  );
  assert.equal(intent.graph?.nodes.find((node) => node.id === "work")?.config.permissionPolicy, undefined,
    "the graph itself carries no permission rewrite from the composer");
});
