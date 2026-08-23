import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  getExtensionCatalog,
  getExtensionDetail,
  getRunExtensionDetail,
  getRunExtensionInvocations,
  getRunExtensions,
} from "../src/api";
import {
  addNodeExtensionId,
  buildExtensionSelection,
  filterExtensionEntries,
  extensionStageBlockReason,
  extensionArgumentBytes,
  findExtensionTrigger,
  isCanonicalNodeExtensionId,
  parseExtensionCatalog,
  parseExtensionDetail,
  parseExtensionInvocations,
  projectExtensionCatalog,
  recognizedExtensionAliasInPrompt,
  retainNodeExtensionArgs,
  removeExtensionTrigger,
  setNodeExtensionArgs,
  stageExtension,
  stagedExtensionIssues,
} from "../src/extensions";
import { ExtensionWorkbench, invocationProviderEventSummary } from "../src/components/ExtensionEvidence";
import { Inspector } from "../src/components/Inspector";
import { ReferenceComposer } from "../src/components/ReferenceComposer";
import type { AppNode } from "../src/graph";
import { deriveRunView } from "../src/runView";
import { validateRoutingGraph } from "../src/routingLanguage";
import { createTaskCommandEnvelope } from "../src/taskCommands";
import type {
  ExtensionCatalog,
  ExtensionCatalogEntry,
  ExtensionInvocationRecord,
  Graph,
  WsEvent,
} from "../src/types";

// The production Vite transform supplies the automatic JSX runtime. The
// lightweight Node component tests execute TSX directly and need the classic
// runtime binding used by tsx for imported component modules.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const capturedAt = 1_787_300_000_000;
const catalogDigest = "a".repeat(64);

function entry(
  id: string,
  kind: ExtensionCatalogEntry["kind"],
  overrides: Partial<ExtensionCatalogEntry> = {},
): ExtensionCatalogEntry {
  return {
    id,
    kind,
    name: id.split(":").at(-1) ?? id,
    aliases: [],
    scope: "project",
    sourceFormat: kind === "skill" ? "spaghedag-skill-v1" : "spaghedag-command-v1",
    sourceId: `source:${id}`,
    displayPath: `.spaghedag/${kind}s/${id.split(":").at(-1)}.md`,
    appliesTo: ".",
    description: `${kind} ${id}`,
    enabled: true,
    valid: true,
    trust: "trusted",
    support: "fully-supported",
    userInvocable: true,
    modelInvocable: kind === "skill",
    argumentDialect: "spaghedag-v1",
    metadata: {},
    extensions: {},
    entrySha256: "b".repeat(64),
    bodySha256: "c".repeat(64),
    bundleSha256: "d".repeat(64),
    entryBytes: 120,
    bodyBytes: 80,
    resources: [],
    warnings: [],
    ...overrides,
  };
}

function catalog(overrides: Partial<ExtensionCatalog> = {}): ExtensionCatalog {
  return {
    protocol: "spaghedag.extensions",
    version: 1,
    view: "catalog",
    frozen: false,
    capturedAt,
    digest: catalogDigest,
    workspaceLabel: "SpagheDAG test workspace",
    entries: [],
    aliases: [],
    conflicts: [],
    warnings: [],
    limits: {
      maxEntries: 256,
      maxDescriptionChars: 2_000,
      maxEntryBytes: 65_536,
      maxFilesPerBundle: 32,
      maxResourceFileBytes: 262_144,
      maxBundleBytes: 1_048_576,
      maxCatalogBytes: 2_097_152,
      maxSelectedSupportBytes: 524_288,
      maxRenderedBytes: 262_144,
      maxArgumentBytes: 8_192,
      maxImplicitInvocations: 2,
    },
    ...overrides,
  };
}

function invocation(overrides: Partial<ExtensionInvocationRecord> = {}): ExtensionInvocationRecord {
  return {
    invocationId: "invocation:1",
    associationId: "association:1",
    extensionId: "skill:review",
    kind: "skill",
    name: "review",
    activation: "explicit",
    reason: "The operator staged the exact stable ID.",
    catalogDigest,
    entrySha256: "b".repeat(64),
    bundleSha256: "d".repeat(64),
    expansionEngine: "spaghedag.arguments/1",
    argsSha256: "e".repeat(64),
    argsBytes: 6,
    expandedArgsSha256: "f".repeat(64),
    renderedSha256: "1".repeat(64),
    renderedBytes: 240,
    selectedResourceIds: [],
    manifestOnlyResourceIds: [],
    support: "fully-supported",
    diagnostics: [],
    createdAt: capturedAt,
    ...overrides,
  };
}

test("catalog parser preserves source order, conflicts, warnings, and frozen evidence", () => {
  const first = entry("skill:project:review", "skill", { aliases: ["review"] });
  const second = entry("command:user:review", "command", {
    aliases: ["review-command"],
    scope: "user",
    argumentDialect: "arguments-only",
    support: "degraded",
    warnings: [{ code: "SCRIPT_INERT", severity: "warning", message: "A helper script is manifest-only." }],
  });
  const parsed = parseExtensionCatalog(catalog({
    frozen: true,
    taskId: "task:1",
    entries: [first, second],
    aliases: [{ alias: "review", status: "ambiguous", extensionIds: [first.id, second.id], reason: "Two imported definitions share the short name." }],
    conflicts: [{ shortName: "review", extensionIds: [first.id, second.id], resolution: "stable-id-required", reason: "The operator must choose an exact stable ID." }],
    warnings: [{ code: "CATALOG_BOUNDED", severity: "warning", message: "Discovery reached a configured bound." }],
  }));
  assert.equal(parsed.frozen, true);
  assert.equal(parsed.taskId, "task:1");
  assert.deepEqual(parsed.entries.map((item) => item.id), [first.id, second.id]);
  assert.equal(parsed.conflicts[0]?.resolution, "stable-id-required");
  assert.equal(parsed.entries[1]?.warnings[0]?.code, "SCRIPT_INERT");
  assert.equal(parsed.entries[1]?.argumentDialect, "arguments-only");
  assert.equal(parsed.warnings[0]?.severity, "warning");
});

test("catalog view and search preserve server ordering and honest empty legacy states", () => {
  const definitions = [
    entry("command:project:test", "command"),
    entry("skill:user:review", "skill", { scope: "user", enabled: false }),
    entry("skill:project:plan", "skill", { support: "unsupported", valid: false }),
  ];
  const parsed = parseExtensionCatalog(catalog({ entries: definitions }));
  const view = projectExtensionCatalog(parsed);
  assert.deepEqual(view.entries.map((item) => item.id), definitions.map((item) => item.id));
  assert.equal(view.skills, 2);
  assert.equal(view.commands, 1);
  assert.equal(view.enabled, 2);
  assert.equal(view.invalid, 1);
  assert.equal(view.unsupported, 1);
  assert.deepEqual(filterExtensionEntries(parsed.entries, "user review", "skill").map((item) => item.id), ["skill:user:review"]);

  const legacy = parseExtensionCatalog(catalog({
    frozen: false,
    taskId: "legacy:1",
    warnings: [{ code: "LEGACY_NO_SNAPSHOT", severity: "warning", message: "No frozen extension catalog exists." }],
  }));
  assert.equal(legacy.frozen, false);
  assert.deepEqual(legacy.entries, []);
  assert.equal(legacy.warnings[0]?.code, "LEGACY_NO_SNAPSHOT");
});

test("raw-text steer detection blocks only deterministic extension aliases", () => {
  const review = entry("skill:project:review", "skill", { name: "review", aliases: ["review", "$review"] });
  const testCommand = entry("command:project:test", "command", { name: "test", aliases: ["test", "/test"] });
  const frozen = catalog({
    entries: [review, testCommand],
    aliases: [
      { alias: "$review", status: "unique", extensionIds: [review.id], reason: "Unique." },
      { alias: "/test", status: "unique", extensionIds: [testCommand.id], reason: "Unique." },
    ],
  });
  assert.equal(recognizedExtensionAliasInPrompt("/test --unit", frozen), "/test");
  assert.equal(recognizedExtensionAliasInPrompt("Please use @review on this", frozen), "@review");
  assert.equal(recognizedExtensionAliasInPrompt("Run $review now", frozen), "$review");
  assert.equal(recognizedExtensionAliasInPrompt("The review should be concise", frozen), undefined);
  assert.equal(recognizedExtensionAliasInPrompt("Please /test later", frozen), undefined);

  const ambiguous = catalog({
    entries: [review, { ...review, id: "skill:user:review" }],
    aliases: [{ alias: "$review", status: "ambiguous", extensionIds: [review.id, "skill:user:review"], reason: "Ambiguous." }],
  });
  assert.equal(recognizedExtensionAliasInPrompt("Please use @review", ambiguous), undefined);
  assert.equal(recognizedExtensionAliasInPrompt("Run $review", ambiguous), undefined);
});

test("malformed or ambiguous evidence fails closed instead of looking verified", () => {
  const definition = entry("skill:review", "skill");
  assert.throws(() => parseExtensionCatalog({ ...catalog(), digest: "short" }), /invalid digest/i);
  assert.throws(() => parseExtensionCatalog(catalog({ entries: [definition, definition] })), /entry IDs must be unique/i);
  assert.throws(() => parseExtensionCatalog(catalog({
    entries: [definition],
    conflicts: [{ shortName: "review", extensionIds: [definition.id, "missing"], resolution: "stable-id-required", reason: "Conflict." }],
  })), /unknown extension/i);
  assert.throws(() => parseExtensionCatalog(catalog({ entries: [entry("skill:unsafe", "skill", {
    resources: [{
      id: "resource:1",
      path: "../escape.sh",
      kind: "script",
      sha256: "9".repeat(64),
      bytes: 20,
      mediaType: "text/x-shellscript",
      binary: false,
      executable: true,
      delivery: "blocked",
      omittedReason: "Dynamic shell is inert in v1.",
    }],
  })] })), /unsafe resource path/i);
});

test("composer triggers and selections keep exact stable IDs and raw arguments", () => {
  assert.deepEqual(findExtensionTrigger("Please use @rev", 15), { kind: "skill", start: 11, end: 15, query: "rev" });
  assert.deepEqual(findExtensionTrigger("/test", 5), { kind: "command", start: 0, end: 5, query: "test" });
  assert.equal(findExtensionTrigger("Please /test", 12), undefined);
  const trigger = findExtensionTrigger("Review with @review")!;
  assert.equal(removeExtensionTrigger("Review with @review", trigger), "Review with ");

  const definition = entry("skill:project:review", "skill", { argumentHint: "paths" });
  const staged = stageExtension([], definition, catalogDigest).map((item) => ({ ...item, argsRaw: "src web" }));
  assert.deepEqual(buildExtensionSelection(staged, "deny", catalogDigest), {
    explicit: [{ extensionId: definition.id, argsRaw: "src web" }],
    implicit: "deny",
    expectedCatalogDigest: catalogDigest,
  });
  assert.equal(stageExtension(staged, definition, catalogDigest), staged);
  assert.deepEqual(stagedExtensionIssues(catalog({ entries: [definition] }), staged), []);
  assert.match(stagedExtensionIssues(catalog({ entries: [{ ...definition, enabled: false }] }), staged)[0] ?? "", /disabled/i);
  assert.match(stagedExtensionIssues(catalog({ entries: [definition], digest: "8".repeat(64) }), staged)[0] ?? "", /different catalog snapshot/i);
});

test("untrusted definitions are blocked consistently in picker gate, action, chip, and send validation", () => {
  const untrusted = entry("skill:cwd:review", "skill", { trust: "untrusted" });
  const reason = extensionStageBlockReason(untrusted);
  assert.equal(reason, "Bind or register this workspace as a trusted project before invoking this definition.");
  const preview = catalog({ entries: [untrusted] });
  const staged = stageExtension([], untrusted, preview.digest);
  assert.match(stagedExtensionIssues(preview, staged)[0] ?? "", /trusted project/i);

  const workbench = renderToStaticMarkup(React.createElement(ExtensionWorkbench, {
    catalog: preview,
    loading: false,
    active: false,
    invocationEvents: [],
    onRetry: () => undefined,
    onStage: () => assert.fail("An untrusted stage action must stay disabled."),
  }));
  assert.match(workbench, /<button[^>]*disabled=""[^>]*title="Bind or register this workspace as a trusted project before invoking this definition\."[^>]*>Stage skill<\/button>/);

  const composer = renderToStaticMarkup(React.createElement(ReferenceComposer, {
    value: "",
    onChange: () => undefined,
    references: [],
    onReferencesChange: () => undefined,
    placeholder: "Describe a task",
    events: [],
    history: [],
    controls: null,
    action: null,
    onSubmit: () => undefined,
    extensionCatalog: preview,
    stagedExtensions: staged,
    onStagedExtensionsChange: () => undefined,
    implicitExtensions: "deny",
    onImplicitExtensionsChange: () => undefined,
    onStageExtension: () => assert.fail("The shared picker gate must reject untrusted definitions."),
    onOpenExtensions: () => undefined,
  }));
  assert.match(composer, /extension-stage-chip[^"\n]*is-untrusted/);
  assert.match(composer, /title="Bind or register this workspace as a trusted project before invoking this definition\."/);
});

test("restrictive tool metadata is presented as audit-only and unenforced", () => {
  const restricted = entry("skill:project:restricted", "skill", {
    support: "degraded",
    extensions: {
      restrictions: {
        allowedTools: ["Read"],
        disallowedTools: ["Bash"],
        semantics: "declared-restrictive-metadata",
        enforcement: "unavailable-v1",
        grantsCapabilities: false,
      },
    },
    warnings: [{
      code: "EXTENSION_TOOL_POLICY_UNENFORCED",
      severity: "warning",
      message: "Restrictive tool metadata is audit-only and is not enforced by the v1 engine.",
    }],
  });
  const html = renderToStaticMarkup(React.createElement(ExtensionWorkbench, {
    catalog: catalog({ entries: [restricted] }),
    loading: false,
    active: false,
    invocationEvents: [],
    onRetry: () => undefined,
    onStage: () => undefined,
  }));
  assert.match(html, /Restrictive tool metadata is declared, not enforced\./);
  assert.match(html, /audit-only/);
  assert.match(html, /never grants or preapproves a capability/);
  assert.doesNotMatch(html, /\beffective\b|\bintersected\b/i);
});

test("start and continuation intents preserve the same exact extension selection wire", () => {
  const selection = {
    explicit: [{ extensionId: "command:project:test", argsRaw: "web" }],
    implicit: "deny" as const,
    expectedCatalogDigest: catalogDigest,
  };
  const start = createTaskCommandEnvelope({
    commandId: "123e4567-e89b-42d3-a456-426614174000",
    taskId: "123e4567-e89b-42d3-a456-426614174001",
    expectedRevision: 0,
    actor: "operator:web:test",
    intent: { type: "task.start", prompt: "Test web", projectId: "project:1", extensions: selection },
  });
  const continuation = createTaskCommandEnvelope({
    commandId: "123e4567-e89b-42d3-a456-426614174002",
    taskId: "123e4567-e89b-42d3-a456-426614174001",
    expectedRevision: 3,
    actor: "operator:web:test",
    intent: { type: "turn.continue", nodeId: "coder", prompt: "Continue", extensions: selection },
  });
  assert.deepEqual(start.intent.extensions, selection);
  assert.deepEqual(continuation.intent.extensions, selection);
});

test("frozen detail validates resource manifests and invocation records", () => {
  const entryManifest = {
    id: "resource:entry",
    path: "SKILL.md",
    kind: "entry" as const,
    sha256: "b".repeat(64),
    bytes: 120,
    mediaType: "text/markdown",
    binary: false,
    executable: false,
    delivery: "text" as const,
  };
  const resource = {
    id: "resource:guide",
    path: "references/guide.md",
    kind: "reference" as const,
    sha256: "9".repeat(64),
    bytes: 40,
    mediaType: "text/markdown",
    binary: false,
    executable: false,
    delivery: "text" as const,
  };
  const definition = entry("skill:review", "skill", { resources: [entryManifest, resource] });
  const detail = parseExtensionDetail({
    protocol: "spaghedag.extensions",
    version: 1,
    view: "detail",
    taskId: "task:1",
    frozen: true,
    entry: definition,
    entryText: "# Review\nInspect the requested scope.",
    resources: [{ manifest: resource, text: "# Guide" }],
  });
  assert.equal(detail.entryText?.startsWith("# Review"), true);
  assert.equal(detail.resources[0]?.text, "# Guide");
  assert.deepEqual(detail.resources.map((item) => item.manifest.id), [resource.id]);

  const parsed = parseExtensionInvocations({
    protocol: "spaghedag.extensions",
    version: 1,
    view: "invocations",
    taskId: "task:1",
    frozen: true,
    invocations: [invocation({ invocationId: "later", createdAt: capturedAt + 5 }), invocation({ invocationId: "earlier" })],
  });
  assert.deepEqual(parsed.invocations.map((item) => item.invocationId), ["later", "earlier"]);
  assert.throws(() => parseExtensionDetail({ ...detail, resources: [{ manifest: { ...resource, sha256: "7".repeat(64) }, text: "# Guide" }] }), /does not match the frozen manifest/i);

  const live = parseExtensionDetail({
    protocol: "spaghedag.extensions",
    version: 1,
    view: "detail",
    frozen: false,
    sourceDivergence: "live",
    diagnostics: [{ code: "EXTENSION_SOURCE_DIVERGED", severity: "warning", message: "A supporting file changed during inspection." }],
    entry: definition,
    entryText: "# Current review source",
    resources: [{ manifest: resource, text: "# Current guide" }],
  });
  assert.equal(live.frozen, false);
  assert.equal(live.sourceDivergence, "live");
  assert.equal(live.diagnostics[0]?.code, "EXTENSION_SOURCE_DIVERGED");
  assert.equal("taskId" in live, false);
  assert.throws(() => parseExtensionDetail({ ...live, taskId: "task:fake" }), /cannot claim a frozen task identity/i);
  const { diagnostics: _diagnostics, ...liveWithoutDiagnostics } = live;
  assert.throws(() => parseExtensionDetail(liveWithoutDiagnostics), /no containment diagnostics/i);
  assert.throws(() => parseExtensionDetail({ ...detail, diagnostics: [] }), /diagnostics belong on the frozen entry/i);
  assert.throws(() => parseExtensionDetail({ ...detail, resources: [] }), /complete supporting-file manifest/i);
  assert.throws(() => parseExtensionDetail({ ...detail, resources: [{ manifest: entryManifest, text: "# Duplicate" }, { manifest: resource, text: "# Guide" }] }), /must not duplicate entryText/i);
  assert.throws(() => parseExtensionDetail({ ...detail, resources: [{ manifest: resource }] }), /exactly one of text or blockedReason/i);
  assert.throws(() => parseExtensionDetail({ ...detail, resources: [{ manifest: resource, text: "# Guide", blockedReason: "Withheld" }] }), /exactly one of text or blockedReason/i);
});

test("extension APIs encode preview and task evidence routes exactly", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  const definition = entry("skill:review/a", "skill");
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requested.push(url);
    let response: unknown;
    if (url === "/api/extensions/skill%3Areview%2Fa?projectId=project%2Fa") response = { protocol: "spaghedag.extensions", version: 1, view: "detail", frozen: false, sourceDivergence: "live", diagnostics: [], entry: definition, resources: [] };
    else if (url.endsWith("/extension-invocations")) response = { protocol: "spaghedag.extensions", version: 1, view: "invocations", taskId: "task/a", frozen: true, invocations: [] };
    else if (url.includes("/extensions/skill%3Areview%2Fa")) response = { protocol: "spaghedag.extensions", version: 1, view: "detail", taskId: "task/a", frozen: true, entry: definition, resources: [] };
    else if (url.startsWith("/api/runs/")) response = catalog({ frozen: true, taskId: "task/a", entries: [definition] });
    else response = catalog({ entries: [definition] });
    return new Response(JSON.stringify(response), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    await getExtensionCatalog({ projectId: "project/a", cwd: "/ignored" });
    await getExtensionDetail("skill:review/a", { projectId: "project/a", cwd: "/ignored" });
    await getRunExtensions("task/a");
    await getRunExtensionDetail("task/a", "skill:review/a");
    await getRunExtensionInvocations("task/a");
    assert.deepEqual(requested, [
      "/api/extensions?projectId=project%2Fa",
      "/api/extensions/skill%3Areview%2Fa?projectId=project%2Fa",
      "/api/runs/task%2Fa/extensions",
      "/api/runs/task%2Fa/extensions/skill%3Areview%2Fa",
      "/api/runs/task%2Fa/extension-invocations",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("node mounts accept only unique bounded canonical IDs and compile fail-closed", () => {
  const canonical = `ext_${"a".repeat(64)}`;
  assert.equal(isCanonicalNodeExtensionId(canonical), true);
  assert.equal(isCanonicalNodeExtensionId("skill:review"), false);
  assert.deepEqual(addNodeExtensionId([], canonical), { ids: [canonical] });
  assert.match(addNodeExtensionId([canonical], canonical).issue ?? "", /already mounted/i);
  assert.match(addNodeExtensionId([], "skill:review").issue ?? "", /canonical/i);
  assert.match(addNodeExtensionId(Array.from({ length: 16 }, (_, index) => `ext_${index.toString(16).padStart(64, "0")}`), `ext_${"f".repeat(64)}`).issue ?? "", /at most 16/i);

  const invalidGraph: Graph = {
    id: "graph:extensions",
    name: "Mounted extension validation",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "coder", type: "model", label: "Coder", config: { provider: "glm", model: "glm-5.3", extensionIds: ["skill:review"] }, position: { x: 100, y: 0 } },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "one", from: "input", to: "coder", kind: "success", channel: "control" },
      { id: "two", from: "coder", to: "output", kind: "success", channel: "control" },
    ],
  };
  assert.equal(validateRoutingGraph(invalidGraph).some((diagnostic) => diagnostic.code === "extension-id" && diagnostic.severity === "error"), true);
});

test("node extension arguments preserve raw templates and compile against mounted IDs and UTF-8 bytes", () => {
  const mounted = `ext_${"a".repeat(64)}`;
  const orphan = `ext_${"b".repeat(64)}`;
  const argsRaw = `--topic $ARGUMENTS --named \${topic}`;
  const configured = setNodeExtensionArgs(undefined, mounted, argsRaw);
  assert.equal(configured[mounted], argsRaw);
  assert.equal(extensionArgumentBytes("éé"), 4);
  assert.deepEqual(retainNodeExtensionArgs({ ...configured, [orphan]: "remove me" }, [mounted]), configured);

  const graph: Graph = {
    id: "graph:extension-args",
    name: "Mounted extension arguments",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "coder", type: "model", label: "Coder", config: { provider: "glm", model: "glm-5.3", extensionIds: [mounted], extensionArgs: configured }, position: { x: 100, y: 0 } },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "one", from: "input", to: "coder", kind: "success", channel: "control" },
      { id: "two", from: "coder", to: "output", kind: "success", channel: "control" },
    ],
  };
  assert.equal(validateRoutingGraph(graph).some((diagnostic) => diagnostic.code.startsWith("extension-arguments")), false);

  const coder = graph.nodes[1]!;
  const invalidGraph: Graph = {
    ...graph,
    nodes: graph.nodes.map((node) => node.id === "coder" ? {
      ...coder,
      config: {
        ...coder.config,
        extensionArgs: { [mounted]: "éé", [orphan]: "orphan" },
      },
    } : node),
  };
  const diagnostics = validateRoutingGraph(invalidGraph, { maxExtensionArgumentBytes: 3 });
  assert.equal(diagnostics.some((diagnostic) => diagnostic.code === "extension-arguments-bytes"), true);
  assert.equal(diagnostics.some((diagnostic) => diagnostic.code === "extension-arguments-orphan"), true);

  const wrongTypeGraph: Graph = {
    ...graph,
    nodes: graph.nodes.map((node) => node.id === "coder" ? {
      ...coder,
      config: { ...coder.config, extensionArgs: { [mounted]: 42 } as unknown as Record<string, string> },
    } : node),
  };
  assert.equal(validateRoutingGraph(wrongTypeGraph).some((diagnostic) => diagnostic.code === "extension-arguments-type"), true);
});

test("node inspector exposes exact raw arguments for every mounted stable ID", () => {
  const mounted = `ext_${"c".repeat(64)}`;
  const graphNode = {
    id: "coder",
    type: "model" as const,
    label: "Coder",
    config: {
      provider: "glm",
      model: "glm-5.3",
      extensionIds: [mounted],
      extensionArgs: { [mounted]: `$ARGUMENTS \${topic}` },
    },
    position: { x: 0, y: 0 },
  };
  const node = {
    id: graphNode.id,
    type: graphNode.type,
    position: graphNode.position,
    data: { node: graphNode },
  } as unknown as AppNode;
  const markup = renderToStaticMarkup(React.createElement(Inspector, {
    node,
    edge: null,
    providers: [],
    maxExtensionArgumentBytes: 32,
    onUpdateNode: () => undefined,
    onUpdateConfig: () => undefined,
    onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined,
    onDeleteNode: () => undefined,
  }));
  assert.match(markup, new RegExp(`aria-label="Raw arguments for extension ${mounted}"`));
  assert.match(markup, /\$ARGUMENTS \$\{topic\}/);
  assert.match(markup, /Arguments stay exact and unexpanded in the graph/);
  assert.match(markup, /\/32 bytes/);
});

test("catalog delivery and invocation phases remain chronological in the run timeline", () => {
  const graph: Graph = {
    id: "graph:1",
    name: "Direct",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "coder", type: "model", label: "Coder", config: { provider: "glm", model: "glm-5.3" }, position: { x: 100, y: 0 } },
    ],
    edges: [],
  };
  const delivery: Extract<WsEvent, { type: "extension-catalog-delivery" }> = {
    type: "extension-catalog-delivery",
    nodeId: "coder",
    provider: "glm",
    model: "glm-5.3",
    effort: "high",
    catalogDigest,
    candidateIds: ["skill:review"],
    selectedIds: ["skill:review"],
    omittedIds: [],
    metadataBytes: 200,
    budgetBytes: 4_096,
    truncated: false,
    phase: "prepared",
    reason: "One eligible definition was selected.",
    ambientRuntimeControl: "controlled",
    ambientRuntimeReason: "Provider-native ambient definitions were disabled.",
    logicalPayloadSha256: "2".repeat(64),
    providerEnvelopeVersion: "glm/1",
    ts: capturedAt,
  };
  const activation: Extract<WsEvent, { type: "extension-invocation" }> = {
    type: "extension-invocation",
    phase: "delivered",
    invocationId: "invocation:1",
    extensionId: "skill:review",
    extensionKind: "skill",
    name: "review",
    activation: "implicit",
    reason: "Matched the review task category.",
    catalogDigest,
    entrySha256: "b".repeat(64),
    bundleSha256: "d".repeat(64),
    argsSha256: "e".repeat(64),
    argsBytes: 0,
    expandedArgsSha256: "f".repeat(64),
    renderedSha256: "1".repeat(64),
    renderedBytes: 240,
    selectedResourceIds: [],
    manifestOnlyResourceIds: [],
    support: "fully-supported",
    nodeId: "coder",
    provider: "glm",
    model: "glm-5.3",
    effort: "high",
    ambientRuntimeControl: "controlled",
    ts: capturedAt + 1,
  };
  const view = deriveRunView(graph, [
    { type: "node-start", nodeId: "coder", provider: "glm", model: "glm-5.3", ts: capturedAt },
    delivery,
    activation,
    { type: "agent-event", nodeId: "coder", sessionId: "session:1", eventType: "future-extension-event", payload: { safe: true } },
    { type: "text", nodeId: "coder", delta: "Working" },
  ], "running");
  assert.deepEqual(view.timeline.map((item) => item.kind), ["stage", "extension-catalog", "extension-invocation", "message"]);
  const evidence = view.timeline[2];
  assert.equal(evidence?.kind, "extension-invocation");
  if (evidence?.kind === "extension-invocation") {
    assert.equal(evidence.event.provider, "glm");
    assert.equal(evidence.event.activation, "implicit");
    assert.equal(evidence.event.catalogDigest, catalogDigest);
  }
});

test("invocation ledger counts chronological provider events rather than unique provider lanes", () => {
  const base: Extract<WsEvent, { type: "extension-invocation" }> = {
    type: "extension-invocation",
    phase: "delivered",
    invocationId: "invocation:external",
    extensionId: "skill:review",
    extensionKind: "skill",
    name: "review",
    activation: "explicit",
    reason: "Delivered to the selected provider.",
    catalogDigest,
    entrySha256: "b".repeat(64),
    bundleSha256: "d".repeat(64),
    argsSha256: "e".repeat(64),
    argsBytes: 0,
    expandedArgsSha256: "f".repeat(64),
    renderedSha256: "1".repeat(64),
    renderedBytes: 120,
    selectedResourceIds: [],
    manifestOnlyResourceIds: [],
    support: "fully-supported",
    nodeId: "review",
    provider: "kimi",
    model: "kimi-code/k2",
    effort: "high",
    ts: capturedAt,
  };
  assert.equal(invocationProviderEventSummary([base]), "kimi/kimi-code/k2 · high");
  assert.equal(invocationProviderEventSummary([base, { ...base, phase: "completed", ts: capturedAt + 1 }]), "2 chronological provider events");
  assert.equal(invocationProviderEventSummary([{ ...base, provider: undefined, model: undefined }]), "No provider event in the loaded task log");
});

test("narrow workbench diagnostics expose stackable regions and container-local summary rules", () => {
  const warning = { code: "EXTENSION_TOOL_POLICY_UNENFORCED", severity: "warning" as const, message: "Restrictive metadata remains audit-only.", displayPath: "user:.claude/commands/review.md" };
  const html = renderToStaticMarkup(React.createElement(ExtensionWorkbench, {
    catalog: catalog({ warnings: [warning] }),
    loading: false,
    active: false,
    invocationEvents: [],
    onRetry: () => undefined,
    onStage: () => undefined,
  }));
  assert.match(html, /extension-diagnostic-code/);
  assert.match(html, /extension-diagnostic-message/);
  assert.match(html, /extension-diagnostic-source/);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /container:\s*extension-workbench\s*\/\s*inline-size/);
  assert.match(css, /@container extension-workbench \(max-width: 620px\)[\s\S]*?\.extension-summary-grid\s*\{\s*grid-template-columns:\s*repeat\(2/);
  assert.match(css, /@container extension-workbench \(max-width: 620px\)[\s\S]*?\.extension-diagnostic\s*\{\s*grid-template-columns:\s*minmax\(0,1fr\)/);
});
