import assert from "node:assert/strict";
import test from "node:test";
import {
  NATIVE_ZCODE_HARNESS_IDENTITY,
  ZCODE_CODING_PLAN_CREDENTIAL_ENV,
  ZcodeProtocolClient,
  ZcodeProtocolError,
  assertSupportedZcodeVersion,
  buildZcodeCodingPlanRuntime,
  launchZcodeProtocol,
  parseZcodeVersion,
  probeZcodeVersion,
  resolveZcodeCommand,
} from "./zcodeProtocol.js";

const fakeServer = String.raw`
const readline = require("node:readline");
const args = process.argv.slice(1);
if (args.includes("--version")) { process.stdout.write("zcode 0.16.3\n"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let callbackRequest;
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === "server-callback") {
    process.stdout.write(JSON.stringify({
      id: callbackRequest.id,
      result: {
        accepted: message.result?.accepted === true,
        resultPresent: Object.hasOwn(message, "result"),
        resultWasNull: message.result === null,
      },
    }) + "\n");
    return;
  }
  if (message.method === "echo") {
    process.stdout.write(JSON.stringify({ method: "session/event", params: { type: "model.streaming" } }) + "\n");
    process.stdout.write(JSON.stringify({ id: message.id, result: { message, jsonrpcPresent: Object.hasOwn(message, "jsonrpc") } }) + "\n");
    return;
  }
  if (message.method === "callback") {
    callbackRequest = message;
    process.stdout.write(JSON.stringify({ id: "server-callback", method: "session/requestRuntimePreferences", params: { sessionId: "s" } }) + "\n");
    return;
  }
  if (message.method === "remote-error") {
    process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32010, message: "busy", data: { sessionId: "s" } } }) + "\n");
    return;
  }
  if (message.method === "oversized") {
    process.stdout.write("x".repeat(2048));
    return;
  }
  if (message.method === "invalid-jsonrpc") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\n");
    return;
  }
  // The hang method deliberately acknowledges nothing.
});
`;

function fakeCommand() {
  return { command: process.execPath, prefixArgs: ["-e", fakeServer, "--"] };
}

function fakeClient(options: ConstructorParameters<typeof ZcodeProtocolClient>[0] = {
  command: process.execPath,
  args: ["-e", fakeServer, "--", "app-server"],
  cwd: process.cwd(),
}): ZcodeProtocolClient {
  return new ZcodeProtocolClient(options);
}

test("native ZCode harness identity stays separate from the GLM model", () => {
  assert.deepEqual(NATIVE_ZCODE_HARNESS_IDENTITY, {
    harness: "zcode-native",
    transport: "zcode-protocol",
    provider: "glm",
  });
});

test("Coding Plan runtime carries only an environment credential reference", () => {
  const runtime = buildZcodeCodingPlanRuntime({
    revision: "runtime-1",
    generatedAt: 123,
    effort: "high",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  });
  assert.equal(runtime.model.modelId, "GLM-5.3");
  assert.equal(runtime.model.variant, "high");
  assert.equal(runtime.provider.source, "ephemeral");
  assert.deepEqual(runtime.provider.apiKey, {
    source: "env",
    name: ZCODE_CODING_PLAN_CREDENTIAL_ENV,
  });
  assert.equal(JSON.stringify(runtime).includes("apiKey\":"), true);
  assert.equal(JSON.stringify(runtime).includes("secret"), false);
  assert.throws(
    () => buildZcodeCodingPlanRuntime({ revision: "bad", effort: "turbo" }),
    (error: unknown) => error instanceof ZcodeProtocolError && error.code === "unsupported_thought_level",
  );
});

test("ZCode command resolution never parses a shell command string", () => {
  assert.deepEqual(resolveZcodeCommand({ SPAGHEDAG_ZCODE_ENTRY: "/opt/zcode/zcode.cjs" }), {
    command: process.execPath,
    prefixArgs: ["/opt/zcode/zcode.cjs"],
  });
  assert.deepEqual(resolveZcodeCommand({ SPAGHEDAG_ZCODE_COMMAND: "/usr/bin/zcode --unsafe" }), {
    command: "/usr/bin/zcode --unsafe",
    prefixArgs: [],
  });
});

test("version probing and exact compatibility gate fail closed", async () => {
  assert.equal(parseZcodeVersion("zcode 0.16.3\n"), "0.16.3");
  assert.equal(await probeZcodeVersion(fakeCommand()), "0.16.3");
  assert.doesNotThrow(() => assertSupportedZcodeVersion("0.16.3"));
  assert.throws(
    () => assertSupportedZcodeVersion("0.17.0"),
    (error: unknown) => error instanceof ZcodeProtocolError && error.code === "unsupported_zcode_version",
  );
});

test("client emits native JSON-lines messages and preserves notifications", async () => {
  const notifications: string[] = [];
  const client = fakeClient({
    command: process.execPath,
    args: ["-e", fakeServer, "--", "app-server"],
    cwd: process.cwd(),
    onNotification(notification) { notifications.push(notification.method); },
  });
  try {
    const result = await client.request<{ message: Record<string, unknown>; jsonrpcPresent: boolean }>("echo", { value: 7 });
    assert.equal(result.message.method, "echo");
    assert.deepEqual(result.message.params, { value: 7 });
    assert.equal(result.jsonrpcPresent, false);
    assert.deepEqual(notifications, ["session/event"]);
  } finally {
    client.close();
    await client.closed;
  }
});

test("client answers host callbacks on the same protocol channel", async () => {
  const client = fakeClient({
    command: process.execPath,
    args: ["-e", fakeServer, "--", "app-server"],
    cwd: process.cwd(),
    onRequest(request) {
      assert.equal(request.method, "session/requestRuntimePreferences");
      return { accepted: true };
    },
  });
  try {
    const result = await client.request<{ accepted: boolean; resultPresent: boolean; resultWasNull: boolean }>("callback", {});
    assert.deepEqual(result, { accepted: true, resultPresent: true, resultWasNull: false });
  } finally {
    client.close();
    await client.closed;
  }
});

test("an undefined host callback result remains an explicit valid response", async () => {
  const client = fakeClient({
    command: process.execPath,
    args: ["-e", fakeServer, "--", "app-server"],
    cwd: process.cwd(),
    onRequest() { return undefined; },
  });
  try {
    const result = await client.request<{
      accepted: boolean;
      resultPresent: boolean;
      resultWasNull: boolean;
    }>("callback", {});
    assert.deepEqual(result, { accepted: false, resultPresent: true, resultWasNull: true });
  } finally {
    client.close();
    await client.closed;
  }
});

test("remote rejection is settled while a timed-out dispatch is uncertain and never resent", async () => {
  const client = fakeClient();
  try {
    await assert.rejects(
      client.request("remote-error", {}),
      (error: unknown) => error instanceof ZcodeProtocolError
        && error.code === "remote_error"
        && error.remoteCode === -32010
        && error.uncertain === false,
    );
    await assert.rejects(
      client.request("hang", { commandId: "stable" }, { timeoutMs: 25 }),
      (error: unknown) => error instanceof ZcodeProtocolError
        && error.code === "request_timeout"
        && error.uncertain === true,
    );
  } finally {
    client.close();
    await client.closed;
  }
});

test("invalid JSON-RPC and oversized lines terminate the native transport", async () => {
  for (const [method, expectedCode, maxLineBytes] of [
    ["invalid-jsonrpc", "protocol_shape_error", undefined],
    ["oversized", "protocol_line_too_large", 512],
  ] as const) {
    const client = fakeClient({
      command: process.execPath,
      args: ["-e", fakeServer, "--", "app-server"],
      cwd: process.cwd(),
      ...(maxLineBytes ? { maxLineBytes } : {}),
    });
    await assert.rejects(
      client.request(method, {}, { timeoutMs: 1000 }),
      (error: unknown) => error instanceof ZcodeProtocolError && error.code === expectedCode,
    );
    client.close();
    await client.closed;
  }
});

test("launch performs the version gate before starting app-server", async () => {
  const launched = await launchZcodeProtocol({
    command: fakeCommand(),
    cwd: process.cwd(),
    supportedVersions: ["0.16.3"],
  });
  try {
    const result = await launched.client.request<{ jsonrpcPresent: boolean }>("echo", {});
    assert.equal(launched.version, "0.16.3");
    assert.equal(result.jsonrpcPresent, false);
  } finally {
    launched.client.close();
    await launched.client.closed;
  }
});
