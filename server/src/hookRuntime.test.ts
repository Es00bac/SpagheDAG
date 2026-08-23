import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import {
  applyPluginRegistryCommand,
  inspectPluginBundle,
  livePluginCatalog,
  parsePluginInspectionRequest,
  parsePluginRegistryCommand,
  resolveTaskPlugins,
} from "./pluginRegistry.js";
import { cancelTaskHooks, runLifecycleHooks, type HookLifecycleRequest } from "./hookRuntime.js";
import { reduceHookCohort } from "./hookReducer.js";
import { interruptTaskTurn, startRun } from "./engine.js";
import { acpRuntime } from "./acp/runtime.js";
import { installDurableStoreForTests } from "./store.js";
import { sha256 } from "./runtimeJournal.js";
import type {
  Graph,
  PluginHookSubject,
  PluginLifecycleEvent,
  PluginRegistryCommandEnvelope,
  RunRecord,
} from "./types.js";

interface RuntimeFixture {
  root: string;
  pluginRoot: string;
  projectRoot: string;
  blobRoot: string;
  runtimeRoot: string;
  marker: string;
  database: string;
}

function fixture(): RuntimeFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spaghedag-hook-runtime-"));
  const value = {
    root,
    pluginRoot: path.join(root, "plugin"),
    projectRoot: path.join(root, "project"),
    blobRoot: path.join(root, "blobs"),
    runtimeRoot: path.join(root, "runtime"),
    marker: path.join(root, "hook-marker"),
    database: path.join(root, "state.sqlite"),
  };
  fs.mkdirSync(value.pluginRoot, { recursive: true });
  fs.mkdirSync(value.projectRoot, { recursive: true });
  return value;
}

function write(root: string, relative: string, content: string, mode?: number): void {
  const target = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, mode === undefined ? undefined : { mode });
}

function graph(): Graph {
  return {
    id: randomUUID(),
    name: "Hook runtime fixture",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "agent", type: "model", label: "Agent", config: { provider: "codex", runtime: "acp" }, position: { x: 100, y: 0 } },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "in-agent", from: "input", to: "agent", kind: "success" },
      { id: "agent-out", from: "agent", to: "output", kind: "success" },
    ],
  };
}

function pluginCommand(expectedRevision: number, intent: PluginRegistryCommandEnvelope["intent"]) {
  return parsePluginRegistryCommand({
    protocol: "spaghedag.plugin-commands",
    version: 1,
    commandId: randomUUID(),
    expectedRevision,
    actor: "operator:hook-runtime-test",
    intent,
  });
}

function installHookTask(input: {
  value: RuntimeFixture;
  store: DurableStore;
  hooks: Array<{
    event: PluginLifecycleEvent;
    required?: boolean;
    matcher?: string;
    script: string;
    timeoutMs?: number;
  }>;
  taskId?: string;
  automation?: RunRecord["automation"];
  admit?: boolean;
}): { taskId: string; turnId: string; run: RunRecord } {
  write(input.value.pluginRoot, ".spaghedag-plugin/plugin.json", JSON.stringify({
    name: `hook-runtime-${randomUUID()}`,
    version: "1.0.0",
  }));
  const definitions = input.hooks.map((hook, index) => {
    const relative = `hooks/hook-${index}.mjs`;
    write(input.value.pluginRoot, relative, hook.script);
    return {
      event: hook.event,
      ...(hook.required ? { required: true } : {}),
      ...(hook.matcher ? { matcher: hook.matcher } : {}),
      ...(hook.timeoutMs ? { timeoutMs: hook.timeoutMs } : {}),
      environmentReferences: ["HOOK_TEST_MARKER"],
      executor: {
        type: "argv",
        executable: "node",
        argv: [`\${SPAGHEDAG_PLUGIN_ROOT}/${relative}`],
      },
    };
  });
  write(input.value.pluginRoot, "hooks/hooks.json", JSON.stringify({ hooks: definitions }));
  const inspection = inspectPluginBundle(parsePluginInspectionRequest({
    source: { type: "local_directory", path: input.value.pluginRoot },
    scope: "user",
  }), { env: process.env, now: 10 });
  assert.equal(inspection.valid, true, JSON.stringify(inspection.diagnostics));
  const pluginId = randomUUID();
  const installed = applyPluginRegistryCommand(pluginCommand(0, {
    type: "plugin.put",
    pluginId,
    inspectionId: inspection.inspectionId,
    expectedBundleSha256: inspection.bundleSha256,
    enabled: true,
  }), 20);
  assert.equal(installed.status, "applied");
  const revisionId = installed.result!.entry!.revisionId;
  const trusted = applyPluginRegistryCommand(pluginCommand(1, {
    type: "plugin.set-hook-trust",
    pluginId,
    revisionId,
    trusted: true,
    hooks: inspection.hookDefinitions.map((hook) => ({
      hookId: hook.hookId,
      hookDefinitionDigest: hook.definitionDigest,
    })),
  }), 21);
  assert.equal(trusted.status, "applied");
  const taskId = input.taskId ?? randomUUID();
  const selected = resolveTaskPlugins({
    taskId,
    selection: {
      mode: "explicit",
      pluginIds: [pluginId],
      expectedCatalogDigest: livePluginCatalog().digest,
    },
    capturedAt: 22,
  });
  assert.ok(selected.catalog.hooks.entries.every((entry) => entry.support === "ready"));
  const taskGraph = graph();
  const run: RunRecord = {
    id: taskId,
    graphId: taskGraph.id,
    graph: taskGraph,
    prompt: "original prompt",
    cwd: input.value.projectRoot,
    plugins: selected.catalog,
    status: "running",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 22,
    ...(input.automation ? { automation: input.automation } : {}),
  };
  const turnId = randomUUID();
  if (input.admit !== false) {
    input.store.beginInitialTaskTurn(run, turnId, { nodeId: "agent", provider: "codex" }, 23);
  }
  return { taskId, turnId, run: input.admit === false ? run : input.store.getRun(taskId)! };
}

function promptRequest(taskId: string, turnId: string, associationId: string, prompt = "exact prompt"): HookLifecycleRequest {
  const bytes = Buffer.from(prompt, "utf8");
  const subject: PluginHookSubject = {
    type: "prompt",
    associationId,
    source: "prompt_queue",
    prompt,
    promptSha256: sha256(bytes),
    promptBytes: bytes.byteLength,
  };
  return {
    taskId,
    event: "UserPromptSubmit",
    path: "provider_prompt",
    subjectId: `prompt:${associationId}`,
    subject,
    matchKey: "prompt_queue",
    scopeKey: `turn:${turnId}`,
    generation: 1,
    originalInput: prompt,
    turnId,
    nodeId: "agent",
    logicalSessionId: `${taskId}:agent`,
    sessionGeneration: 1,
    dispatchId: randomUUID(),
    provider: "codex",
  };
}

const READ_STDIN = "let raw=''; for await (const chunk of process.stdin) raw += chunk; JSON.parse(raw);";
const MARK = "await import('node:fs').then(({appendFileSync})=>appendFileSync(process.env.HOOK_TEST_MARKER,'x'));";

async function waitUntil(predicate: () => boolean, message: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

test("exact turn interrupt kills its prompt hook cohort without poisoning a later turn", async () => {
  const value = fixture();
  const previous = {
    blob: process.env.SPAGHEDAG_EXTENSION_BLOB_DIR,
    runtime: process.env.SPAGHEDAG_HOOK_RUNTIME_DIR,
    marker: process.env.HOOK_TEST_MARKER,
    runTurn: acpRuntime.runTurn,
  };
  process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = value.blobRoot;
  process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = value.runtimeRoot;
  process.env.HOOK_TEST_MARKER = value.marker;
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  const taskId = randomUUID();
  const turnId = randomUUID();
  const lateMarker = `${value.marker}.late`;
  let providerDispatches = 0;
  acpRuntime.runTurn = async () => {
    providerDispatches += 1;
    return { status: "ok", text: "must not dispatch", usage: { inputTokens: 0, outputTokens: 0 } };
  };
  try {
    const installed = installHookTask({
      value,
      store,
      taskId,
      admit: false,
      hooks: [{
        event: "UserPromptSubmit",
        required: true,
        timeoutMs: 10_000,
        script: `${READ_STDIN}${MARK}
          const {spawn}=await import('node:child_process');
          spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setTimeout(()=>require('node:fs').writeFileSync(process.env.HOOK_TEST_MARKER+'.late','escaped'),900);setInterval(()=>{},1000)"],{stdio:'ignore'});
          process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`,
      }],
    });
    startRun({
      taskId,
      turnId,
      graph: installed.run.graph,
      graphId: installed.run.graphId,
      prompt: installed.run.prompt,
      cwd: value.projectRoot,
      plugins: installed.run.plugins,
    });
    await waitUntil(() => fs.existsSync(value.marker), "prompt hook did not start");
    assert.equal(interruptTaskTurn(taskId, turnId, randomUUID()), true);
    await waitUntil(() => store.getTaskTurn(turnId)?.status === "interrupted", "interrupted turn did not settle");
    assert.equal(providerDispatches, 0);

    // Cancellation is scoped to the exact interrupted turn. A later turn can
    // execute the same frozen hook, while the old process tree remains dead.
    const nextTurnId = randomUUID();
    const nextRun = runLifecycleHooks(promptRequest(taskId, nextTurnId, randomUUID()));
    await waitUntil(
      () => fs.existsSync(value.marker) && fs.readFileSync(value.marker, "utf8") === "xx",
      "later turn hook was poisoned by the prior interrupt",
    );
    cancelTaskHooks(taskId, nextTurnId);
    const nextResult = await nextRun;
    assert.equal(nextResult.allowed, false);
    await new Promise<void>((resolve) => setTimeout(resolve, 1_050));
    assert.equal(fs.existsSync(lateMarker), false);
  } finally {
    acpRuntime.runTurn = previous.runTurn;
    restore();
    store.close();
    if (previous.blob === undefined) delete process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
    else process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = previous.blob;
    if (previous.runtime === undefined) delete process.env.SPAGHEDAG_HOOK_RUNTIME_DIR;
    else process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = previous.runtime;
    if (previous.marker === undefined) delete process.env.HOOK_TEST_MARKER;
    else process.env.HOOK_TEST_MARKER = previous.marker;
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("trusted subprocess deny is exact-once across replay and stop cancellation is turn-scoped", async () => {
  const value = fixture();
  const previous = {
    blob: process.env.SPAGHEDAG_EXTENSION_BLOB_DIR,
    runtime: process.env.SPAGHEDAG_HOOK_RUNTIME_DIR,
    marker: process.env.HOOK_TEST_MARKER,
  };
  process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = value.blobRoot;
  process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = value.runtimeRoot;
  process.env.HOOK_TEST_MARKER = value.marker;
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    const task = installHookTask({
      value,
      store,
      hooks: [{
        event: "UserPromptSubmit",
        required: true,
        script: `${READ_STDIN}${MARK}process.stdout.write(JSON.stringify({action:'deny',reason:'fixture deny'}));`,
      }],
    });
    const associationId = randomUUID();
    const request = promptRequest(task.taskId, task.turnId, associationId);
    const denied = await runLifecycleHooks(request);
    assert.equal(denied.allowed, false);
    assert.equal(denied.needsOperator, false);
    assert.equal(denied.decision?.outcome, "denied");
    assert.equal(fs.readFileSync(value.marker, "utf8"), "x");

    // Exact HTTP/queue replay observes the settled activation and never starts
    // a second subprocess, even if volatile dispatch identity changed.
    const regeneratedTurnId = randomUUID();
    const replay = await runLifecycleHooks({
      ...request,
      turnId: regeneratedTurnId,
      scopeKey: `turn:${regeneratedTurnId}`,
      generation: 2,
      sessionGeneration: 2,
      dispatchId: randomUUID(),
    });
    assert.equal(replay.allowed, false);
    assert.equal(fs.readFileSync(value.marker, "utf8"), "x");

    cancelTaskHooks(task.taskId, task.turnId);
    const nextTurnId = randomUUID();
    const next = await runLifecycleHooks(promptRequest(task.taskId, nextTurnId, randomUUID()));
    assert.equal(next.allowed, false);
    assert.equal(fs.readFileSync(value.marker, "utf8"), "xx");
  } finally {
    restore();
    store.close();
    if (previous.blob === undefined) delete process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
    else process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = previous.blob;
    if (previous.runtime === undefined) delete process.env.SPAGHEDAG_HOOK_RUNTIME_DIR;
    else process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = previous.runtime;
    if (previous.marker === undefined) delete process.env.HOOK_TEST_MARKER;
    else process.env.HOOK_TEST_MARKER = previous.marker;
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("observed-only provider tool failure is evidence-only even for a required hook", async () => {
  const value = fixture();
  const previous = {
    blob: process.env.SPAGHEDAG_EXTENSION_BLOB_DIR,
    runtime: process.env.SPAGHEDAG_HOOK_RUNTIME_DIR,
    marker: process.env.HOOK_TEST_MARKER,
  };
  process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = value.blobRoot;
  process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = value.runtimeRoot;
  process.env.HOOK_TEST_MARKER = value.marker;
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    const task = installHookTask({
      value,
      store,
      hooks: [{
        event: "PostToolUse",
        required: true,
        // deny is illegal for PostToolUse. On observed-only provider telemetry
        // that invalid result remains evidence and must fail open.
        script: `${READ_STDIN}${MARK}process.stdout.write(JSON.stringify({action:'deny',reason:'must not enforce'}));`,
      }],
    });
    const callId = randomUUID();
    const result = await runLifecycleHooks({
      taskId: task.taskId,
      event: "PostToolUse",
      path: "provider_native_tool",
      subjectId: `tool:${callId}:post`,
      subject: {
        type: "tool",
        callId,
        operation: "provider.tool",
        matchKey: "provider.tool",
        inputSha256: sha256("null"),
        inputBytes: 4,
        outcome: "succeeded",
        outputSha256: sha256("null"),
        outputBytes: 4,
      },
      matchKey: "provider.tool",
      scopeKey: `turn:${task.turnId}`,
      generation: 1,
      originalInput: null,
      turnId: task.turnId,
      nodeId: "agent",
      logicalSessionId: `${task.taskId}:agent`,
      sessionGeneration: 1,
      dispatchId: randomUUID(),
      provider: "codex",
    });
    assert.equal(result.allowed, true);
    assert.equal(result.needsOperator, false);
    assert.deepEqual(result.contexts, []);
    assert.equal(result.decision?.outcome, "observed");
    assert.equal(fs.readFileSync(value.marker, "utf8"), "x");
  } finally {
    restore();
    store.close();
    if (previous.blob === undefined) delete process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
    else process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = previous.blob;
    if (previous.runtime === undefined) delete process.env.SPAGHEDAG_HOOK_RUNTIME_DIR;
    else process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = previous.runtime;
    if (previous.marker === undefined) delete process.env.HOOK_TEST_MARKER;
    else process.env.HOOK_TEST_MARKER = previous.marker;
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("frozen reducer gives a definitive deny precedence over a sibling required failure", () => {
  const deniedEntry = { frozenOrder: 0, required: false };
  const failedEntry = { frozenOrder: 1, required: true };
  const reduced = reduceHookCohort({
    event: "PreToolUse",
    originalInput: { path: "safe.txt" },
    outputs: [
      { entry: deniedEntry, output: { action: "deny", reason: "policy" }, failed: false },
      { entry: failedEntry, failed: true },
    ],
    maxContextBytes: 1024,
  });
  assert.equal(reduced.allowed, false);
  assert.equal(reduced.needsOperator, false);
  assert.equal(reduced.evidence.outcome, "denied");
  assert.equal(reduced.evidence.permission, "deny");
  assert.equal(reduced.evidence.requiredFailure, true);
  assert.equal(reduced.evidence.reason, "hook_denied");
});

test("actual Stop continuation is reduced once and exact replay does not respawn", async () => {
  const value = fixture();
  const previous = {
    blob: process.env.SPAGHEDAG_EXTENSION_BLOB_DIR,
    runtime: process.env.SPAGHEDAG_HOOK_RUNTIME_DIR,
    marker: process.env.HOOK_TEST_MARKER,
  };
  process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = value.blobRoot;
  process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = value.runtimeRoot;
  process.env.HOOK_TEST_MARKER = value.marker;
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    const task = installHookTask({
      value,
      store,
      hooks: [{
        event: "Stop",
        script: `${READ_STDIN}${MARK}process.stdout.write(JSON.stringify({action:'continue',prompt:'one more check'}));`,
      }],
    });
    const sourceDispatchId = randomUUID();
    const output = Buffer.from("first answer", "utf8");
    const request: HookLifecycleRequest = {
      taskId: task.taskId,
      event: "Stop",
      path: "provider_stop",
      subjectId: `stop:${sourceDispatchId}`,
      subject: {
        type: "stop",
        dispatchId: sourceDispatchId,
        status: "ok",
        outputSha256: sha256(output),
        outputBytes: output.byteLength,
        continuationConsumed: false,
      },
      matchKey: "agent",
      scopeKey: `turn:${task.turnId}`,
      generation: 1,
      originalInput: { status: "ok", output: "first answer" },
      turnId: task.turnId,
      nodeId: "agent",
      logicalSessionId: `${task.taskId}:agent`,
      sessionGeneration: 1,
      dispatchId: sourceDispatchId,
      provider: "codex",
    };
    const result = await runLifecycleHooks(request);
    assert.equal(result.continuation, "one more check");
    assert.equal(result.decision?.outcome, "continued");
    assert.equal(fs.readFileSync(value.marker, "utf8"), "x");
    const replay = await runLifecycleHooks(request);
    assert.equal(replay.continuation, "one more check");
    assert.equal(fs.readFileSync(value.marker, "utf8"), "x");
    const artifacts = store.claimHookDeferredArtifacts({
      taskId: task.taskId,
      turnId: task.turnId,
      kind: "stop_continuation",
      dispatchId: `hook-continuation:${sourceDispatchId}`,
      sourceDispatchId,
    });
    assert.deepEqual(artifacts.map((artifact) => artifact.content), ["one more check"]);
    store.settleHookDeferredArtifacts(artifacts.map((artifact) => artifact.artifactId), true);
  } finally {
    restore();
    store.close();
    if (previous.blob === undefined) delete process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
    else process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = previous.blob;
    if (previous.runtime === undefined) delete process.env.SPAGHEDAG_HOOK_RUNTIME_DIR;
    else process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = previous.runtime;
    if (previous.marker === undefined) delete process.env.HOOK_TEST_MARKER;
    else process.env.HOOK_TEST_MARKER = previous.marker;
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("successful leader cannot leave a descendant process outside hook supervision", async () => {
  const value = fixture();
  const previous = {
    blob: process.env.SPAGHEDAG_EXTENSION_BLOB_DIR,
    runtime: process.env.SPAGHEDAG_HOOK_RUNTIME_DIR,
    marker: process.env.HOOK_TEST_MARKER,
  };
  process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = value.blobRoot;
  process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = value.runtimeRoot;
  process.env.HOOK_TEST_MARKER = value.marker;
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    const childSource = "setTimeout(()=>require('node:fs').writeFileSync(process.env.HOOK_TEST_MARKER,'escaped'),700)";
    const task = installHookTask({
      value,
      store,
      hooks: [{
        event: "UserPromptSubmit",
        script: `${READ_STDIN}const {spawn}=await import('node:child_process');`
          + `spawn(process.execPath,['-e',${JSON.stringify(childSource)}],{stdio:'ignore'}).unref();`
          + "process.stdout.write(JSON.stringify({action:'abstain'}));",
      }],
    });
    const result = await runLifecycleHooks(promptRequest(task.taskId, task.turnId, randomUUID()));
    assert.equal(result.allowed, true);
    assert.equal(result.decision?.reason, "advisory_hook_failure_fail_open");
    const activation = store.listTaskHookActivations({ taskId: task.taskId, limit: 1 }).items[0]!;
    const detail = store.getTaskHookActivation(task.taskId, activation.activationId)!;
    assert.equal(detail.runs[0]?.reason, "hook_descendant_outlived_leader");
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(fs.existsSync(value.marker), false);
  } finally {
    restore();
    store.close();
    if (previous.blob === undefined) delete process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
    else process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = previous.blob;
    if (previous.runtime === undefined) delete process.env.SPAGHEDAG_HOOK_RUNTIME_DIR;
    else process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = previous.runtime;
    if (previous.marker === undefined) delete process.env.HOOK_TEST_MARKER;
    else process.env.HOOK_TEST_MARKER = previous.marker;
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("parallel same-scope activations serialize without dropping sibling evidence", async () => {
  const value = fixture();
  const previous = {
    blob: process.env.SPAGHEDAG_EXTENSION_BLOB_DIR,
    runtime: process.env.SPAGHEDAG_HOOK_RUNTIME_DIR,
    marker: process.env.HOOK_TEST_MARKER,
  };
  process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = value.blobRoot;
  process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = value.runtimeRoot;
  process.env.HOOK_TEST_MARKER = value.marker;
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    const task = installHookTask({
      value,
      store,
      hooks: [{
        event: "UserPromptSubmit",
        script: "let raw=''; for await (const chunk of process.stdin) raw += chunk;"
          + "const input=JSON.parse(raw); await new Promise(r=>setTimeout(r,60));"
          + "await import('node:fs').then(({appendFileSync})=>appendFileSync(process.env.HOOK_TEST_MARKER,input.subject.associationId+'\\n'));"
          + "process.stdout.write(JSON.stringify({action:'abstain'}));",
      }],
    });
    const first = promptRequest(task.taskId, task.turnId, "association-a");
    const second = promptRequest(task.taskId, task.turnId, "association-b");
    const results = await Promise.all([runLifecycleHooks(first), runLifecycleHooks(second)]);
    assert.ok(results.every((result) => result.allowed && !result.needsOperator));
    assert.deepEqual(fs.readFileSync(value.marker, "utf8").trim().split("\n"), [
      "association-a",
      "association-b",
    ]);
    const activations = store.listTaskHookActivations({ taskId: task.taskId, limit: 10 });
    assert.equal(activations.items.length, 2);
    assert.ok(activations.items.every((activation) => activation.status === "settled"));
  } finally {
    restore();
    store.close();
    if (previous.blob === undefined) delete process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
    else process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = previous.blob;
    if (previous.runtime === undefined) delete process.env.SPAGHEDAG_HOOK_RUNTIME_DIR;
    else process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = previous.runtime;
    if (previous.marker === undefined) delete process.env.HOOK_TEST_MARKER;
    else process.env.HOOK_TEST_MARKER = previous.marker;
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("managed filesystem preflight failures expose only stable path-free reasons", async () => {
  const value = fixture();
  const previous = {
    blob: process.env.SPAGHEDAG_EXTENSION_BLOB_DIR,
    runtime: process.env.SPAGHEDAG_HOOK_RUNTIME_DIR,
    marker: process.env.HOOK_TEST_MARKER,
  };
  process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = value.blobRoot;
  process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = value.runtimeRoot;
  process.env.HOOK_TEST_MARKER = value.marker;
  const store = new DurableStore(value.database);
  const restore = installDurableStoreForTests(store);
  try {
    const task = installHookTask({
      value,
      store,
      hooks: [{ event: "UserPromptSubmit", script: `${READ_STDIN}process.stdout.write(JSON.stringify({action:'abstain'}));` }],
    });
    fs.writeFileSync(value.runtimeRoot, "not-a-directory");
    const result = await runLifecycleHooks(promptRequest(task.taskId, task.turnId, randomUUID()));
    assert.equal(result.allowed, true);
    const activation = store.listTaskHookActivations({ taskId: task.taskId, limit: 1 }).items[0]!;
    const detail = store.getTaskHookActivation(task.taskId, activation.activationId)!;
    assert.equal(detail.runs[0]?.reason, "hook_executor_preflight_failed");
    const publicEvidence = JSON.stringify({
      detail,
      events: store.listTaskEvents(task.taskId),
    });
    assert.equal(publicEvidence.includes(value.root), false);
    assert.equal(publicEvidence.includes(value.runtimeRoot), false);
  } finally {
    restore();
    store.close();
    if (previous.blob === undefined) delete process.env.SPAGHEDAG_EXTENSION_BLOB_DIR;
    else process.env.SPAGHEDAG_EXTENSION_BLOB_DIR = previous.blob;
    if (previous.runtime === undefined) delete process.env.SPAGHEDAG_HOOK_RUNTIME_DIR;
    else process.env.SPAGHEDAG_HOOK_RUNTIME_DIR = previous.runtime;
    if (previous.marker === undefined) delete process.env.HOOK_TEST_MARKER;
    else process.env.HOOK_TEST_MARKER = previous.marker;
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});
