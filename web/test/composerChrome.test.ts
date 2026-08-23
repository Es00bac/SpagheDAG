import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ComposerDeliveryToggle,
  ComposerModeTray,
  ComposerStatusChips,
  EvidenceDisclosure,
  PermissionChip,
} from "../src/components/ComposerChrome";
import { McpSessionConfigurationCard } from "../src/components/McpWorkbench";
import type { WsEvent } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

test("the status chip row is one thin line: status, active lane, elapsed, queue, controls", () => {
  const markup = renderToStaticMarkup(React.createElement(ComposerStatusChips, {
    status: "running",
    activeLabel: "glm building",
    elapsed: "14m",
    queued: 2,
    paused: false,
    onTogglePause: () => undefined,
    onInterrupt: () => undefined,
    interruptible: true,
    expanded: false,
    onToggleExpanded: () => undefined,
  }));
  assert.match(markup, /running/);
  assert.match(markup, /glm building/);
  assert.match(markup, /14m/);
  assert.match(markup, /2 queued/);
  assert.match(markup, /Pause queue/);
  assert.match(markup, /Interrupt active turn/);
  assert.match(markup, /Toggle turn controls/);
  assert.match(markup, /role="status"/);
  assert.ok(!markup.includes("list"), "no block layout elements");

  const blocked = renderToStaticMarkup(React.createElement(ComposerStatusChips, {
    status: "running",
    blockedReason: "session_policy_blocked",
    onToggleExpanded: () => undefined,
  }));
  assert.match(blocked, /⚠ blocked · session policy blocked/, "blocked admission is always visible");
  assert.match(blocked, /role="alert"/);
});

test("the delivery toggle is a compact two-button switch for queue versus steer", () => {
  const markup = renderToStaticMarkup(React.createElement(ComposerDeliveryToggle, {
    mode: "queue",
    onChange: () => undefined,
  }));
  assert.match(markup, /aria-pressed="true"[^>]*>Queue/, "the active mode reads pressed");
  assert.match(markup, /Steer/);
  assert.ok(markup.startsWith('<div'), "the toggle is one inline row, not stacked cards");
});

test("the permission chip colors full access as a warning", () => {
  const full = renderToStaticMarkup(React.createElement(PermissionChip, { mode: "full", onChange: () => undefined }));
  assert.match(full, /full-access/);
  assert.match(full, /Full access/);
  assert.match(full, /aria-label="Task permission mode"/);
  const ask = renderToStaticMarkup(React.createElement(PermissionChip, { mode: "ask", onChange: () => undefined }));
  assert.ok(!ask.includes("full-access"));
  assert.match(ask, /Ask before changes/);
});

test("the mode tray keeps flow and posture bottom-right and hides posture when the flow has none", () => {
  const markup = renderToStaticMarkup(React.createElement(ComposerModeTray, {
    flows: [{ id: "direct", name: "Direct Model" }, { id: "balanced", name: "Balanced Delivery" }],
    selectedFlowId: "balanced",
    onSelectFlow: () => undefined,
    postures: [{ id: "swift", label: "Swift" }, { id: "deep", label: "Deep" }],
    selectedPostureId: "deep",
    onSelectPosture: () => undefined,
  }));
  assert.match(markup, /aria-label="Flow"/);
  assert.match(markup, /aria-label="Reasoning posture"/);
  assert.match(markup, /Balanced Delivery/);
  assert.match(markup, /Swift/);
  assert.match(markup, /Deep/);
  const bare = renderToStaticMarkup(React.createElement(ComposerModeTray, {
    flows: [{ id: "direct", name: "Direct Model" }],
    selectedFlowId: "direct",
    onSelectFlow: () => undefined,
    postures: [],
    selectedPostureId: "",
    onSelectPosture: () => undefined,
  }));
  assert.doesNotMatch(bare, /Reasoning posture/);
});

test("evidence renders one disclosure down, never ambient", () => {
  const markup = renderToStaticMarkup(React.createElement(EvidenceDisclosure, null, "rev 7 · digest abc"));
  assert.match(markup, /<details[^>]*>/);
  assert.match(markup, /<summary>Evidence<\/summary>/);
  assert.match(markup, /rev 7 · digest abc/);
});

function mcpSessionEvent(): Extract<WsEvent, { type: "mcp-session-configuration" }> {
  return {
    type: "mcp-session-configuration",
    nodeId: "exec-1",
    provider: "claude",
    sessionId: "session-1",
    catalogDigest: "a".repeat(64),
    configurationDigest: "b".repeat(64),
    servers: [
      { serverId: "c".repeat(36), name: "blender", transport: "stdio" },
      { serverId: "d".repeat(36), name: "fetch", transport: "stdio" },
    ],
    credentialState: "environment_references",
    missingEnvironmentVariables: ["BLENDER_TOKEN"],
    adapterSupport: { stdio: true, http: false, sse: false },
    phase: "adapter-accepted",
    reason: "frozen configuration bound",
    resumed: false,
    ts: 1,
  } as unknown as Extract<WsEvent, { type: "mcp-session-configuration" }>;
}

test("in-transcript MCP configuration cards collapse to a one-liner with disclosure", () => {
  const markup = renderToStaticMarkup(React.createElement(McpSessionConfigurationCard, {
    event: mcpSessionEvent(),
    nodeLabel: "Engineer",
  }));
  assert.ok(markup.startsWith("<details"), "the card is a collapsed disclosure by default");
  assert.match(markup, /MCP · 2 servers/);
  assert.match(markup, /Engineer · claude · adapter accepted/);
  assert.match(markup, /1 missing env/, "actionable flags stay visible in the one-liner");
  const summary = markup.slice(0, markup.indexOf("</summary>"));
  assert.ok(!summary.includes("aaaaaaaa"), "digests never render in the summary line");
  assert.match(markup, /evidence-line-body/, "the full evidence remains one disclosure down");
});
