#!/usr/bin/env node
import fs from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

const input = Writable.toWeb(process.stdout);
const output = Readable.toWeb(process.stdin);
const stream = acp.ndJsonStream(input, output);

acp.agent({ name: "spaghedag-mcp-test-agent" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: false,
      mcpCapabilities: {
        http: process.env.SPAGHEDAG_FAKE_MCP_HTTP === "1",
        sse: process.env.SPAGHEDAG_FAKE_MCP_SSE === "1",
        acp: false,
      },
    },
  }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    const capture = process.env.SPAGHEDAG_FAKE_MCP_CAPTURE;
    if (capture) fs.appendFileSync(capture, `${JSON.stringify(params.mcpServers)}\n`, "utf8");
    return { sessionId: globalThis.crypto.randomUUID() };
  })
  .onRequest(acp.methods.agent.authenticate, () => ({}))
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    if (process.env.SPAGHEDAG_FAKE_MCP_STDERR) {
      process.stderr.write(`${process.env.SPAGHEDAG_FAKE_MCP_STDERR}\n`);
    }
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "fake MCP ACP response" },
      },
    });
    return { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 4 } };
  })
  .onNotification(acp.methods.agent.session.cancel, () => undefined)
  .connect(stream);
