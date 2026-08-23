import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BrowserStaleCapture,
  OperatorSessionStatus,
} from "../src/components/OperatorSessionStatus";
import {
  operatorSessionScope,
  operatorSessionStaleCopy,
  operatorSessionStaleReason,
} from "../src/operatorSessions";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

test("operator sessions become stale only for exact disappearance evidence", () => {
  assert.equal(operatorSessionStaleReason({ status: 404 }), "unknown_session");
  assert.equal(operatorSessionStaleReason(new Error("server unreachable (is the backend running on :4173?)")), "server_disappeared");
  assert.equal(operatorSessionStaleReason({ status: 500 }), undefined);
  assert.equal(operatorSessionStaleReason(new Error("Terminal output poll timed out; retrying.")), undefined);
  assert.match(operatorSessionStaleCopy("terminal", "unknown_session"), /exact server terminal process no longer exists/i);
  assert.match(operatorSessionStaleCopy("browser", "server_disappeared"), /cannot prove that it survived/i);
});

test("local operator scope fails closed across task, project, and workspace switches", () => {
  assert.deepEqual(operatorSessionScope({ taskId: "task/a", projectId: "project/a", cwd: "/work/a" }), {
    key: "task:task/a",
    label: "Task task/a",
  });
  assert.equal(operatorSessionScope({ projectId: "project/a", cwd: "/work/a" }).key, "project:project/a");
  assert.equal(operatorSessionScope({ cwd: "/work/a" }).key, "workspace:/work/a");
  assert.equal(operatorSessionScope({}).key, "fresh:unbound");
  assert.notEqual(
    operatorSessionScope({ taskId: "task/a", cwd: "/same" }).key,
    operatorSessionScope({ taskId: "task/b", cwd: "/same" }).key,
    "tasks sharing one cwd still require isolated local tool state",
  );
});

test("stale session presentation is explicit, accessible, and never claims resume", () => {
  const capturedAt = Date.UTC(2026, 7, 22, 18, 30, 0);
  const status = renderToStaticMarkup(React.createElement(OperatorSessionStatus, {
    kind: "browser",
    state: "stale",
    ownerKey: "task:task/a",
    sessionId: "browser-session-a",
    staleReason: "unknown_session",
    capturedAt,
    onStartReplacement: () => undefined,
  }));
  assert.match(status, /role="status"/);
  assert.match(status, /aria-live="polite"/);
  assert.match(status, /Browser stale · previous session ended/);
  assert.match(status, /Start replacement/);
  assert.match(status, /task:task\/a/);
  assert.match(status, /browser-session-a/);
  assert.doesNotMatch(status, /\bResume\b/i);

  const watermark = renderToStaticMarkup(React.createElement(BrowserStaleCapture, { capturedAt }));
  assert.match(watermark, /Stale capture · read-only/);
  assert.match(watermark, /not a restored tab/);
  assert.match(watermark, /role="img"/);
});

test("terminal and browser integration disable stale interaction and reject late cross-scope responses", () => {
  const source = readFileSync(new URL("../src/components/OperatorDock.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const runConsole = readFileSync(new URL("../src/components/RunConsole.tsx", import.meta.url), "utf8");
  assert.match(source, /ownerKey, retireTransport/);
  assert.match(source, /scopeGenerationRef\.current !== scopeGeneration/);
  assert.match(source, /disabled=\{!browserInteractive\}/);
  assert.match(source, /tabIndex=\{browserInteractive \? 0 : -1\}/);
  assert.match(source, /BrowserStaleCapture/);
  assert.match(source, /className="browser-tab-close"/);
  assert.match(app, /serverUnavailable=\{Boolean\(providersError && \/server unreachable\/i\.test\(providersError\)\)\}/);
  assert.match(runConsole, /serverUnavailable=\{serverUnavailable\}/);
});

test("stale operator evidence remains readable and narrow-screen actions remain visible", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.operator-session-status strong\s*\{[^}]*font-size:\s*12px/s);
  assert.match(css, /\.operator-session-status p\s*\{[^}]*font-size:\s*11px/s);
  assert.match(css, /\.operator-session-status small\s*\{[^}]*font-size:\s*10px/s);
  assert.match(css, /\.browser-viewport\.stale \.browser-canvas img\s*\{[^}]*pointer-events:\s*none/s);
  assert.match(css, /\.browser-stale-watermark span\s*\{[^}]*font-size:\s*12px/s);
  assert.match(css, /@media \(max-width:\s*720px\)[^]*\.operator-session-status > \.button\s*\{[^}]*width:\s*100%/s);
});
