import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AmbientMcpImportSection } from "../src/components/McpWorkbench";
import { ComposerMcpNudge, EvidenceAgeLine } from "../src/components/TaskOutcomeCards";
import { STALE_EVIDENCE_DAYS, evidenceAge } from "../src/runView";
import type { AmbientMcpCandidate } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const DAY = 24 * 60 * 60 * 1_000;

test("evidence age labels days and flags staleness past the threshold", () => {
  assert.equal(STALE_EVIDENCE_DAYS, 14);
  const now = Date.now();
  assert.deepEqual(evidenceAge(undefined, now), { label: "never seen", stale: false, days: undefined });
  assert.deepEqual(evidenceAge(now, now), { label: "last seen today", stale: false, days: 0 });
  assert.deepEqual(evidenceAge(now - 2 * DAY, now), { label: "last seen 2d ago", stale: false, days: 2 });
  const stale = evidenceAge(now - 16 * DAY, now);
  assert.equal(stale.label, "last seen 16d ago");
  assert.equal(stale.stale, true);
  assert.equal(evidenceAge(now - (STALE_EVIDENCE_DAYS + 1) * DAY, now).stale, true);
});

test("the evidence age line renders the stale marker only past the threshold", () => {
  const now = Date.now();
  const staleMarkup = renderToStaticMarkup(React.createElement(EvidenceAgeLine, { lastSeenAt: now - 16 * DAY, now }));
  assert.match(staleMarkup, /last seen 16d ago/);
  assert.match(staleMarkup, /stale evidence/);
  assert.match(staleMarkup, /stale/);
  const freshMarkup = renderToStaticMarkup(React.createElement(EvidenceAgeLine, { lastSeenAt: now - DAY, now }));
  assert.match(freshMarkup, /last seen 1d ago/);
  assert.doesNotMatch(freshMarkup, /stale evidence/);
  const never = renderToStaticMarkup(React.createElement(EvidenceAgeLine, { lastSeenAt: undefined, now }));
  assert.match(never, /never seen/);
});

function ambientCandidate(overrides: Partial<AmbientMcpCandidate> = {}): AmbientMcpCandidate {
  return {
    name: "blender",
    transport: "stdio",
    command: "uvx",
    args: ["blender-mcp"],
    argsPreview: "blender-mcp",
    envReferences: [
      { name: "BLENDER_PORT", valuePreview: "8015", secretShaped: false },
      { name: "API_TOKEN", valuePreview: "<env>", secretShaped: true },
    ],
    sourcePath: "/home/operator/.claude.json",
    source: "claude-user",
    alreadyRegistered: false,
    registrable: true,
    ...overrides,
  };
}

test("the ambient import section lists candidates with a register action and no secret values", () => {
  const registered: string[] = [];
  const markup = renderToStaticMarkup(React.createElement(AmbientMcpImportSection, {
    candidates: [ambientCandidate(), ambientCandidate({ name: "remote", transport: "http", command: undefined, url: "https://tools.example/mcp", source: "codex-user", envReferences: [] })],
    onRegister: (candidate) => registered.push(candidate.name),
    onRescan: () => undefined,
  }));
  assert.match(markup, /Found in your harness configs/);
  assert.match(markup, /blender/);
  assert.match(markup, /uvx blender-mcp/);
  assert.match(markup, /remote/);
  assert.match(markup, /https:\/\/tools\.example\/mcp/);
  assert.match(markup, /2 env references/);
  assert.match(markup, /Register…/);
  assert.match(markup, /needs credential/, "the literal-secret marker surfaces per server");
  assert.match(markup, /secret values are never imported/);
  assert.ok(/<button[^>]*>Register…<\/button>/.test(markup), "each row offers the register action");
  assert.match(
    renderToStaticMarkup(React.createElement(AmbientMcpImportSection, {
      candidates: [ambientCandidate({ registrable: false, command: "uvx", rawCommand: "uvx" })],
      onRegister: () => undefined,
      onRescan: () => undefined,
      onDismiss: () => undefined,
    })),
    /Unresolvable/,
    "unresolvable harness commands cannot be registered",
  );
  assert.equal(renderToStaticMarkup(React.createElement(AmbientMcpImportSection, { candidates: [], onRegister: () => undefined, onRescan: () => undefined })), "");
  void registered;
});

test("the composer MCP nudge shows the discovered count with inline and workbench actions", () => {
  const noop = () => undefined;
  const markup = renderToStaticMarkup(React.createElement(ComposerMcpNudge, { count: 3, onAdd: noop, onOpenWorkbench: noop, onDismiss: noop }));
  assert.match(markup, /3 servers found in your harness configs/);
  assert.match(markup, /Add for this task/);
  assert.match(markup, /Review in MCP workbench/);
  assert.match(markup, /Dismiss MCP setup hint/);
  assert.match(markup, /role="status"/);
  const single = renderToStaticMarkup(React.createElement(ComposerMcpNudge, { count: 1, onAdd: noop, onOpenWorkbench: noop, onDismiss: noop }));
  assert.match(single, /1 server found/);
  assert.equal(renderToStaticMarkup(React.createElement(ComposerMcpNudge, { count: 0, onAdd: noop, onOpenWorkbench: noop, onDismiss: noop })), "");
});
