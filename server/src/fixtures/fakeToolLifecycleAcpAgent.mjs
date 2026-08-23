#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

const shutdownDelayMs = Number(process.env.SPAGHEDAG_FAKE_ACP_SHUTDOWN_DELAY_MS ?? 0);
const resumeLoadCapture = process.env.SPAGHEDAG_FAKE_ACP_RESUME_LOAD_CAPTURE;
const sessionRequestCapture = process.env.SPAGHEDAG_FAKE_ACP_SESSION_REQUEST_CAPTURE;
const steeringCapture = process.env.SPAGHEDAG_FAKE_ACP_STEERING_CAPTURE;
const steeringEnabled = process.env.SPAGHEDAG_FAKE_ACP_STEERING === "1";
const loadOnly = process.env.SPAGHEDAG_FAKE_ACP_LOAD_ONLY === "1";
const supportsResume = Boolean(resumeLoadCapture || sessionRequestCapture);
let activePrompt = false;
let injectedText = "";
let resolveSteering;
const captureBoundary = (value) => {
  if (resumeLoadCapture) appendFileSync(resumeLoadCapture, `${value}\n`);
};
const captureSessionRequest = (method, params) => {
  if (sessionRequestCapture) {
    appendFileSync(sessionRequestCapture, `${JSON.stringify({ method, _meta: params._meta ?? null })}\n`);
  }
};
const kimiStyleModes = {
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "auto", name: "Auto" },
    { id: "plan", name: "Plan" },
    { id: "yolo", name: "YOLO" },
  ],
};
// A non-Kimi adapter with no native auto-equivalent mode set.
const noAutoModes = {
  currentModeId: "agent",
  availableModes: [
    { id: "read-only", name: "Read-only" },
    { id: "agent", name: "Agent" },
    { id: "agent-full-access", name: "Full access" },
  ],
};
const advertisedModes = process.env.SPAGHEDAG_FAKE_ACP_NO_AUTO_MODES === "1"
  ? noAutoModes
  : kimiStyleModes;
if (Number.isFinite(shutdownDelayMs) && shutdownDelayMs > 0) {
  process.on("SIGTERM", () => {
    setTimeout(() => process.exit(0), shutdownDelayMs);
  });
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

function promptText(prompt) {
  return prompt
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

async function update(client, sessionId, value) {
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: value,
  });
}

acp.agent({ name: "spaghedag-tool-lifecycle-test-agent" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    ...(steeringEnabled ? { _meta: { steering: { supported: true } } } : {}),
    agentCapabilities: supportsResume
      ? { loadSession: true, ...(loadOnly ? {} : { sessionCapabilities: { resume: {} } }) }
      : { loadSession: false },
  }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    captureBoundary("new");
    captureSessionRequest("new", params);
    return {
      sessionId: globalThis.crypto.randomUUID(),
      ...(resumeLoadCapture ? { modes: advertisedModes } : {}),
    };
  })
  .onRequest(acp.methods.agent.session.load, ({ params }) => {
    captureBoundary("load");
    captureSessionRequest("load", params);
    return resumeLoadCapture ? { modes: advertisedModes } : {};
  })
  .onRequest(acp.methods.agent.session.resume, ({ params }) => {
    captureBoundary("resume");
    captureSessionRequest("resume", params);
    return resumeLoadCapture ? { modes: advertisedModes } : {};
  })
  .onRequest(acp.methods.agent.session.setMode, ({ params }) => {
    if (resumeLoadCapture && existsSync(resumeLoadCapture)
      && readFileSync(resumeLoadCapture, "utf8").includes("setMode:")) {
      throw new Error("Internal error");
    }
    captureBoundary(`setMode:${params.modeId}`);
    return {};
  })
  .onRequest(acp.methods.agent.authenticate, () => ({}))
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    captureBoundary("prompt");
    const prompt = promptText(params.prompt);
    activePrompt = true;
    if (prompt.includes("wait-for-steer")) {
      await new Promise((resolve, reject) => {
        resolveSteering = resolve;
        const timer = setTimeout(() => reject(new Error("steering fixture timed out")), 5_000);
        timer.unref();
      });
      await update(client, params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `steered:${injectedText}` },
      });
    } else if (prompt.includes("fragmented-resolved")) {
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "fragmented-call",
        title: "Fragmented tool",
        kind: "read",
        status: "pending",
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "fragmented-call",
        status: "in_progress",
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "fragmented-call",
        rawOutput: { fragment: "output without a status must preserve in_progress" },
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "fragmented-call",
        status: "completed",
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "fragmented-call",
        rawOutput: { final: true },
      });
      await update(client, params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "fragmented tool resolved" },
      });
    } else if (prompt.includes("multiple-terminal")) {
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "completed-at-create",
        title: "Already complete",
        status: "completed",
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "fails-later",
        title: "Expected tool failure",
        status: "in_progress",
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "fails-later",
        rawOutput: { diagnostic: "ordinary failure" },
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "fails-later",
        status: "failed",
      });
      await update(client, params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "both tool lifecycles are terminal" },
      });
    } else if (prompt.includes("mixed-unresolved")) {
      await update(client, params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "preamble before unfinished tools" },
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "private-id-completed",
        title: "Completed /private/completed.txt",
        status: "in_progress",
        rawInput: { token: "secret-completed" },
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "private-id-completed",
        status: "completed",
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "private-id-unresolved",
        title: "Unresolved /private/unfinished.txt",
        status: "in_progress",
        rawInput: { token: "secret-unresolved" },
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "private-id-unresolved",
        rawOutput: { partial: "not terminal proof" },
      });
    } else if (prompt.includes("fragment-storm")) {
      // Deterministic amplification probe: thousands of one-character text and
      // thought fragments around tool/usage semantic boundaries. The exact
      // expected concatenations are reproduced by the test with the same
      // generators.
      for (let i = 0; i < 5000; i += 1) {
        await update(client, params.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: String.fromCharCode(97 + (i % 26)) },
        });
      }
      for (let i = 0; i < 3000; i += 1) {
        await update(client, params.sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: String.fromCharCode(48 + (i % 10)) },
        });
      }
      await update(client, params.sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "" },
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "storm-call",
        title: "Storm tool",
        kind: "read",
        status: "in_progress",
      });
      await update(client, params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "storm-call",
        status: "completed",
      });
      await update(client, params.sessionId, {
        sessionUpdate: "usage_update",
        used: 12,
        size: 34,
      });
      for (let i = 0; i < 1500; i += 1) {
        await update(client, params.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: String.fromCharCode(65 + (i % 26)) },
        });
      }
    } else if (prompt.includes("fragment-then-error")) {
      for (let i = 0; i < 100; i += 1) {
        await update(client, params.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: String.fromCharCode(97 + (i % 26)) },
        });
      }
      throw new Error("adapter exploded mid-turn");
    } else {
      await update(client, params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "tool-free continuation" },
      });
    }
    activePrompt = false;
    resolveSteering = undefined;
    return { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 4 } };
  })
  .onRequest("_session/steering", (params) => params, ({ params }) => {
    const text = promptText(params.prompt ?? []);
    if (steeringCapture) {
      appendFileSync(steeringCapture, `${JSON.stringify({
        sessionId: params.sessionId,
        idleBehavior: params._meta?.steering?.idleBehavior ?? null,
        text,
        activePrompt,
      })}\n`);
    }
    if (!activePrompt || !resolveSteering) {
      return { outcome: "promptRequired", reason: "noRunningTurn" };
    }
    injectedText = text;
    resolveSteering();
    return { outcome: "injected" };
  })
  .onNotification(acp.methods.agent.session.cancel, () => undefined)
  .connect(stream);
