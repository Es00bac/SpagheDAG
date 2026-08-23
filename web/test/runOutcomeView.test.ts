import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  OperatorDecisionCard,
  TaskLoadErrorBanner,
} from "../src/components/TaskOutcomeCards";
import {
  operatorDecisionsFor,
  taskOutcomeBadge,
  timelineWindow,
  TIMELINE_WINDOW_SIZE,
} from "../src/runView";
import type { WsEvent } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

test("taskOutcomeBadge only marks completed tasks that need the operator or delivered advice", () => {
  assert.equal(taskOutcomeBadge("ok", "needs_operator"), "needs_operator");
  assert.equal(taskOutcomeBadge("ok", "advisory"), "advisory");
  assert.equal(taskOutcomeBadge("ok", "delivered"), undefined);
  assert.equal(taskOutcomeBadge("ok", undefined), undefined);
  assert.equal(taskOutcomeBadge("running", "needs_operator"), undefined);
  assert.equal(taskOutcomeBadge("error", "advisory"), undefined);
  assert.equal(taskOutcomeBadge(undefined, "advisory"), undefined);
});

test("timelineWindow keeps the newest cards and reports the hidden prefix", () => {
  const items = Array.from({ length: 250 }, (_, index) => index);
  const windowed = timelineWindow(items);
  assert.equal(windowed.hiddenCount, 50);
  assert.equal(windowed.visible.length, TIMELINE_WINDOW_SIZE);
  assert.equal(windowed.visible[0], 50);
  assert.equal(windowed.visible.at(-1), 249);

  const expanded = timelineWindow(items, TIMELINE_WINDOW_SIZE + 200);
  assert.equal(expanded.hiddenCount, 0);
  assert.equal(expanded.visible.length, 250);
  assert.equal(expanded.visible[0], 0);

  const small = timelineWindow([1, 2, 3]);
  assert.equal(small.hiddenCount, 0);
  assert.deepEqual(small.visible, [1, 2, 3]);
});

function synthesisEvent(decisions: Array<{ id: string; title: string; detail: string }>): WsEvent {
  return {
    type: "synthesis-evaluated",
    nodeId: "judge",
    provider: "claude",
    model: "sonnet",
    synthesis: {
      protocol: "spaghedag.synthesis",
      version: 1,
      synthesisId: `synthesis_${"1".repeat(64)}`,
      text: "Advisory plan.",
      assessment: {
        protocol: "spaghedag.assessment",
        version: 1,
        assessmentId: `assessment_${"1".repeat(64)}`,
        verdict: "pass",
        reason: "Well synthesized advice.",
        evidence: [],
        ...(decisions.length > 0 ? { operatorDecisions: decisions } : {}),
      },
      sourceResultIds: [],
      contributions: [],
      judge: { provider: "claude", model: "sonnet" },
      rubricSha256: "2".repeat(64),
    },
    ts: 1,
  } as WsEvent;
}

test("operatorDecisionsFor reads the latest synthesis assessment and stays empty otherwise", () => {
  const decisions = [
    { id: "license-choice", title: "Pick the license", detail: "Choose between CC-BY-4.0 and the internal default." },
  ];
  assert.deepEqual(operatorDecisionsFor([
    { type: "text", nodeId: "worker", delta: "working" },
    synthesisEvent(decisions),
    { type: "text", nodeId: "worker", delta: "done" },
  ]), decisions);
  assert.deepEqual(operatorDecisionsFor([
    synthesisEvent(decisions),
    synthesisEvent([]),
  ]), [], "the latest synthesis wins");
  assert.deepEqual(operatorDecisionsFor([{ type: "text", nodeId: "worker", delta: "no judge here" }]), []);
});

test("OperatorDecisionCard separates blocking decisions from recorded assumptions", () => {
  const markup = renderToStaticMarkup(React.createElement(OperatorDecisionCard, {
    decisions: [
      { id: "license-choice", title: "Pick the license", detail: "Choose between CC-BY-4.0 and the internal default.", blocking: true },
      { id: "publish-window", title: "Approve the publish window", detail: "Resolved with the default window and recorded." },
    ],
  }));
  assert.match(markup, /Decisions needed from the operator/);
  assert.match(markup, /blocking/);
  assert.match(markup, /Pick the license/);
  assert.match(markup, /Approve the publish window/);
  assert.match(markup, /continuation composer/);
  const assumptionsOnly = renderToStaticMarkup(React.createElement(OperatorDecisionCard, {
    decisions: [
      { id: "render-style", title: "Pick a render style", detail: "Resolved with the painterly default." },
    ],
  }));
  assert.match(assumptionsOnly, /Assumptions this run recorded/);
  assert.match(assumptionsOnly, /Nothing here halted the flow/);
  assert.equal(renderToStaticMarkup(React.createElement(OperatorDecisionCard, { decisions: [] })), "");
});

test("TaskLoadErrorBanner states the failure and offers Retry for the same task", () => {
  const markup = renderToStaticMarkup(React.createElement(TaskLoadErrorBanner, {
    error: { id: "task-1", message: "response exceeded the size limit" },
    onRetry: () => undefined,
    onDismiss: () => undefined,
  }));
  assert.match(markup, /Could not open task: response exceeded the size limit/);
  assert.match(markup, /Retry/);
  assert.match(markup, /Dismiss/);
  assert.match(markup, /role="alert"/);
  assert.ok(/<button[^>]*>Retry<\/button>/.test(markup), "banner must render a retry button");
});
