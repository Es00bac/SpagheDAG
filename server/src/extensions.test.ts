import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableStore } from "./durableStore.js";
import {
  ExtensionContractError,
  emptyExtensionCatalogView,
  expandExtensionArguments,
  extensionExportSnapshot,
  extensionCatalogView,
  extensionDetailView,
  extensionInvocationsView,
  invocationRecordsForNode,
  liveExtensionDetailView,
  prepareExtensionDispatch,
  resolveExtensionCatalog,
  resolveExtensionInvocations,
  resolveGraphExtensionInvocations,
  resolveGraphNodeExtensionInvocations,
} from "./extensions.js";
import type { ExtensionCatalog, Graph, RunRecord } from "./types.js";

function temporaryFixture(prefix: string): {
  root: string;
  project: string;
  config: string;
  home: string;
  admin: string;
  blobs: string;
  env: NodeJS.ProcessEnv;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const project = path.join(root, "project");
  const config = path.join(root, "config");
  const home = path.join(root, "home");
  const admin = path.join(root, "admin");
  const blobs = path.join(root, "extension-blobs");
  fs.mkdirSync(path.join(project, ".git"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(admin, { recursive: true });
  return {
    root,
    project,
    config,
    home,
    admin,
    blobs,
    env: {
      SPAGHEDAG_CONFIG_HOME: config,
      SPAGHEDAG_EXTENSION_BLOB_DIR: blobs,
    },
  };
}

function write(root: string, relative: string, content: string | Buffer, mode?: number): string {
  const target = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, mode === undefined ? undefined : { mode });
  return target;
}

function skill(name: string, description: string, body: string, extra = ""): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}\n`;
}

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function resolveFixture(
  fixture: ReturnType<typeof temporaryFixture>,
  overrides: Partial<Parameters<typeof resolveExtensionCatalog>[0]> = {},
): ExtensionCatalog {
  return resolveExtensionCatalog({
    cwd: fixture.project,
    projectTrusted: true,
    homeDir: fixture.home,
    adminRoot: fixture.admin,
    env: fixture.env,
    capturedAt: 123,
    ...overrides,
  });
}

function runRecord(
  taskId: string,
  catalog?: ExtensionCatalog,
  invocations: RunRecord["extensionInvocations"] = [],
): RunRecord {
  return {
    id: taskId,
    graphId: "test",
    graph: { id: "test", name: "Test", nodes: [], edges: [] },
    prompt: "test",
    ...(catalog ? { extensions: catalog } : {}),
    extensionInvocations: invocations,
    activeExtensionInvocationIds: invocations?.map((item) => item.invocationId) ?? [],
    activeExtensionImplicit: "deny",
    status: "ok",
    events: [],
    finalOutput: "done",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 123,
  };
}

test("discovery is deterministic, provider-neutral, conflict-visible, and path-safe", () => {
  const fixture = temporaryFixture("spaghedag-extensions-discovery-");
  try {
    write(fixture.config, "spaghedag/skills/shared/SKILL.md", skill(
      "shared",
      "Handle a shared native user workflow safely.",
      "USER BODY",
    ));
    write(fixture.project, ".spaghedag/skills/shared/SKILL.md", skill(
      "shared",
      "Handle a shared native project workflow safely.",
      "PROJECT BODY",
    ));
    write(fixture.project, ".agents/skills/portable/SKILL.md", skill(
      "portable",
      "Handle portable agent workflows for this repository.",
      "PORTABLE BODY",
    ));
    write(fixture.project, ".claude/skills/vendor/SKILL.md", skill(
      "vendor",
      "Handle vendor compatibility workflows for Claude.",
      "VENDOR BODY",
    ));
    write(fixture.config, "spaghedag/commands/review.md", "Review the selected change carefully.");

    const first = resolveFixture(fixture, { capturedAt: 100 });
    const second = resolveFixture(fixture, { capturedAt: 200 });
    assert.equal(first.digest, second.digest);
    assert.deepEqual(first.entries.map((entry) => entry.id), second.entries.map((entry) => entry.id));
    assert.equal(first.entries.filter((entry) => entry.name === "shared").length, 2);
    assert.equal(first.conflicts.find((conflict) => conflict.shortName === "shared")?.extensionIds.length, 2);
    assert.equal(first.aliases.find((alias) => alias.alias === "$shared")?.status, "ambiguous");
    assert.ok(first.entries.some((entry) => entry.sourceFormat === "agents-skill-v1"));
    assert.ok(first.entries.some((entry) => entry.sourceFormat === "claude-skill-v1"));
    assert.ok(first.entries.some((entry) => entry.sourceFormat === "spaghedag-command-v1"));
    assert.ok(first.entries.every((entry) => !entry.displayPath.startsWith("/")));
    assert.equal(JSON.stringify(first).includes(fixture.root), false);

    const vendor = first.entries.find((entry) => entry.sourceFormat === "claude-skill-v1");
    assert.equal(vendor?.modelInvocable, false);
    assert.ok(vendor?.warnings.some((warning) => warning.code === "EXTENSION_VENDOR_IMPLICIT_DISABLED"));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("vendor compatibility discovery preserves native invocation identity and fallback semantics", () => {
  const fixture = temporaryFixture("spaghedag-extensions-vendor-");
  try {
    write(fixture.project, ".kimi-code/skills/project-kimi/SKILL.md", skill(
      "project-kimi",
      "Handle project-local Kimi work.",
      "KIMI PROJECT BODY",
    ));
    write(fixture.project, ".claude/skills/deploy-staging/SKILL.md", [
      "---",
      "name: Deploy to staging",
      "model: claude-opus",
      "---",
      "Deploy the selected service to staging safely.",
      "",
      "Use @references/procedure.md and the verified deployment procedure.",
    ].join("\n"));
    write(fixture.project, ".claude/commands/frontend/component.md", [
      "---",
      "name: Ignored display command name",
      "---",
      "Review the component $ARGUMENTS.",
    ].join("\n"));
    write(fixture.home, ".codex/prompts/review.md", [
      "---",
      "name: ignored-codex-name",
      "---",
      "Review $ARGUMENTS.",
    ].join("\n"));
    const catalog = resolveFixture(fixture, { frozen: false });
    const kimi = catalog.entries.find((entry) => entry.sourceFormat === "kimi-skill-v1"
      && entry.scope === "project");
    assert.equal(kimi?.name, "project-kimi");
    assert.equal(kimi?.valid, true);
    const claudeSkill = catalog.entries.find((entry) => entry.sourceFormat === "claude-skill-v1");
    assert.equal(claudeSkill?.name, "deploy-staging");
    assert.equal(claudeSkill?.description, "Deploy the selected service to staging safely.");
    assert.equal(claudeSkill?.valid, true);
    assert.equal(claudeSkill?.extensions.declaredDisplayName, "Deploy to staging");
    assert.equal(claudeSkill?.support, "degraded");
    assert.ok(claudeSkill?.warnings.some((warning) => warning.code === "EXTENSION_VENDOR_BEHAVIOR_UNSUPPORTED"));
    assert.ok(claudeSkill?.warnings.some((warning) => warning.code === "EXTENSION_CLAUDE_FILE_REFERENCES_UNRESOLVED"));
    const claudeCommand = catalog.entries.find((entry) => entry.sourceFormat === "claude-command-v1");
    assert.equal(claudeCommand?.name, "component");
    assert.match(claudeCommand?.displayPath ?? "", /frontend\/component\.md$/);
    const codexPrompt = catalog.entries.find((entry) => entry.sourceFormat === "codex-prompt-v1");
    assert.equal(codexPrompt?.name, "review");
    assert.ok(codexPrompt?.aliases.includes("/prompts:review"));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("portable names are strict and the selected project root never trusts a parent repository", () => {
  const fixture = temporaryFixture("spaghedag-extensions-boundary-");
  try {
    const monorepo = path.join(fixture.root, "monorepo");
    const selected = path.join(monorepo, "apps", "selected");
    fs.mkdirSync(path.join(monorepo, ".git"), { recursive: true });
    fs.mkdirSync(selected, { recursive: true });
    write(monorepo, ".agents/skills/parent-only/SKILL.md", skill(
      "parent-only",
      "This parent Skill must not cross the selected project boundary.",
      "PARENT SECRET",
    ));
    write(selected, ".agents/skills/good-name/SKILL.md", skill(
      "good-name",
      "A valid portable Skill within the exact selected root.",
      "GOOD",
    ));
    write(selected, ".agents/skills/BadName/SKILL.md", skill(
      "BadName",
      "An invalid portable Skill name.",
      "BAD",
    ));
    write(selected, ".agents/skills/different-dir/SKILL.md", skill(
      "different-name",
      "A mismatched portable Skill name.",
      "MISMATCH",
    ));
    const catalog = resolveExtensionCatalog({
      cwd: selected,
      projectTrusted: true,
      homeDir: fixture.home,
      adminRoot: fixture.admin,
      env: fixture.env,
      frozen: false,
      capturedAt: 123,
    });
    assert.equal(catalog.entries.some((entry) => entry.name === "parent-only"), false);
    assert.equal(catalog.entries.find((entry) => entry.name === "good-name")?.valid, true);
    for (const name of ["BadName", "different-name"]) {
      const entry = catalog.entries.find((candidate) => candidate.name === name)!;
      assert.equal(entry.valid, false);
      assert.ok(entry.warnings.some((warning) => warning.code === "EXTENSION_AGENTS_SKILL_NAME_INVALID"));
    }
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("ad-hoc project entries are inspectable but cannot activate or become implicit", () => {
  const fixture = temporaryFixture("spaghedag-extensions-trust-");
  try {
    write(fixture.project, ".spaghedag/skills/local/SKILL.md", skill(
      "local",
      "Handle local repository release verification carefully.",
      "UNTRUSTED PROJECT BODY",
    ));
    const catalog = resolveFixture(fixture, { frozen: true, projectTrusted: false });
    const entry = catalog.entries.find((item) => item.name === "local");
    assert.equal(entry?.trust, "untrusted");
    assert.equal(resolveExtensionInvocations({
      catalog,
      prompt: "Use local repository release verification carefully",
      associationId: "implicit-untrusted",
      selection: { explicit: [], implicit: "allow" },
      env: fixture.env,
    }).length, 0);
    assert.throws(
      () => resolveExtensionInvocations({
        catalog,
        prompt: "explicit",
        associationId: "explicit-untrusted",
        selection: { explicit: [{ extensionId: entry!.id }], implicit: "deny" },
        env: fixture.env,
      }),
      (error) => error instanceof ExtensionContractError
        && error.code === "EXTENSION_PROJECT_UNTRUSTED"
        && error.httpStatus === 403,
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("KIMI_CODE_HOME replaces the default root and Kimi directory versus flat validation is source-accurate", () => {
  const fixture = temporaryFixture("spaghedag-extensions-kimi-home-");
  try {
    write(fixture.home, ".kimi-code/skills/default-skill/SKILL.md", skill(
      "default-skill",
      "Default Kimi home Skill.",
      "DEFAULT",
    ));
    write(fixture.home, ".kimi-code/skills/missing-name/SKILL.md", [
      "---",
      "description: Directory Skills require a declared name.",
      "---",
      "DIRECTORY",
    ].join("\n"));
    write(fixture.home, ".kimi-code/skills/flat-note.md", "# Flat note\n\nFlat Kimi instructions.");
    const defaults = resolveFixture(fixture, { frozen: false });
    const defaultEntry = defaults.entries.find((entry) => entry.name === "default-skill")!;
    assert.equal(defaultEntry.valid, true);
    assert.equal(defaults.entries.find((entry) => entry.name === "missing-name")?.valid, false);
    const flat = defaults.entries.find((entry) => entry.name === "flat-note")!;
    assert.equal(flat.valid, true);
    assert.equal(flat.description, "Flat note");

    const same = resolveFixture(fixture, {
      frozen: false,
      env: { ...fixture.env, KIMI_CODE_HOME: path.join(fixture.home, ".kimi-code") },
    });
    assert.equal(same.entries.find((entry) => entry.name === "default-skill")?.id, defaultEntry.id);
    assert.equal(same.entries.filter((entry) => entry.id === defaultEntry.id).length, 1);
    assert.equal(same.digest, defaults.digest);

    const alternate = path.join(fixture.root, "alternate-kimi");
    write(alternate, "skills/alternate/SKILL.md", skill(
      "alternate",
      "Alternate Kimi home Skill.",
      "ALTERNATE",
    ));
    const replaced = resolveFixture(fixture, {
      frozen: false,
      env: { ...fixture.env, KIMI_CODE_HOME: alternate },
    });
    assert.equal(replaced.entries.some((entry) => entry.name === "default-skill"), false);
    assert.equal(replaced.entries.find((entry) => entry.name === "alternate")?.sourceFormat, "kimi-skill-v1");
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("agents/openai.yaml is frozen with the bundle and controls implicit policy without granting tools", () => {
  const fixture = temporaryFixture("spaghedag-extensions-openai-meta-");
  try {
    write(fixture.project, ".agents/skills/metadata-proof/SKILL.md", skill(
      "metadata-proof",
      "Validate OpenAI Skill metadata behavior.",
      "PROOF",
    ));
    write(fixture.project, ".agents/skills/metadata-proof/agents/openai.yaml", [
      "policy:",
      "  allow_implicit_invocation: false",
      "dependencies:",
      "  tools:",
      "    - type: mcp",
      "      value: source-control",
    ].join("\n"));
    write(fixture.project, ".agents/skills/invalid-meta/SKILL.md", skill(
      "invalid-meta",
      "Validate invalid OpenAI Skill metadata.",
      "INVALID",
    ));
    write(fixture.project, ".agents/skills/invalid-meta/agents/openai.yaml", [
      "policy:",
      "  allow_implicit_invocation: sometimes",
    ].join("\n"));
    const catalog = resolveFixture(fixture, { frozen: true, taskId: "openai-meta" });
    const proof = catalog.entries.find((entry) => entry.name === "metadata-proof")!;
    assert.equal(proof.modelInvocable, false);
    assert.equal(proof.support, "degraded");
    assert.equal((proof.extensions.openai as Record<string, unknown>).implicitPolicy, false);
    assert.ok(proof.warnings.some((warning) => warning.code === "EXTENSION_OPENAI_IMPLICIT_DISABLED"));
    assert.ok(proof.warnings.some((warning) => warning.code === "EXTENSION_OPENAI_TOOL_DEPENDENCIES_UNVERIFIED"));
    assert.equal(catalog.entries.find((entry) => entry.name === "invalid-meta")?.valid, false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("agents/openai.yaml semantics and manifest are derived from one captured byte snapshot", () => {
  const fixture = temporaryFixture("spaghedag-extensions-openai-race-");
  const metadata = path.join(fixture.project, ".agents/skills/race-meta/agents/openai.yaml");
  const firstBytes = "policy:\n  allow_implicit_invocation: false\n";
  const secondBytes = "policy:\n  allow_implicit_invocation: true\n";
  const originalClose = fs.closeSync;
  let mutated = false;
  try {
    write(fixture.project, ".agents/skills/race-meta/SKILL.md", skill(
      "race-meta",
      "Prove metadata snapshot consistency.",
      "RACE META",
    ));
    write(fixture.project, ".agents/skills/race-meta/agents/openai.yaml", firstBytes);
    fs.closeSync = ((fd: number) => {
      let openedPath: string | undefined;
      try {
        openedPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      } catch {
        // Descriptor path is best-effort only for the test seam.
      }
      originalClose(fd);
      if (!mutated && openedPath && path.resolve(openedPath) === path.resolve(metadata)) {
        mutated = true;
        fs.writeFileSync(metadata, secondBytes);
      }
    }) as typeof fs.closeSync;
    const catalog = resolveFixture(fixture, { frozen: true, taskId: "metadata-race" });
    const entry = catalog.entries.find((candidate) => candidate.name === "race-meta")!;
    const manifest = entry.resources.find((resource) => resource.path === "agents/openai.yaml")!;
    assert.equal(mutated, true);
    assert.equal(manifest.sha256, hash(firstBytes));
    assert.equal((entry.extensions.openai as Record<string, unknown>).implicitPolicy, false);
    assert.equal(entry.modelInvocable, false);
    assert.equal(fs.readFileSync(path.join(fixture.blobs, manifest.sha256), "utf8"), firstBytes);
  } finally {
    fs.closeSync = originalClose;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("live detail exposes revalidated text without writing the content-addressed store", () => {
  const fixture = temporaryFixture("spaghedag-extensions-live-");
  try {
    write(fixture.project, ".spaghedag/skills/inspect/SKILL.md", skill(
      "inspect",
      "Inspect current extension source before trusting it.",
      "Read references/guide.md.",
    ));
    write(fixture.project, ".spaghedag/skills/inspect/references/guide.md", "SAFE LIVE GUIDE");
    const catalog = resolveFixture(fixture, { frozen: false, projectTrusted: false });
    assert.equal(fs.existsSync(fixture.blobs), false);
    const entry = catalog.entries.find((item) => item.name === "inspect")!;
    const detail = liveExtensionDetailView({
      cwd: fixture.project,
      projectTrusted: false,
      homeDir: fixture.home,
      adminRoot: fixture.admin,
      env: fixture.env,
      capturedAt: 123,
    }, entry.id);
    assert.equal(detail.frozen, false);
    assert.equal(detail.sourceDivergence, "live");
    assert.match(detail.entryText ?? "", /Inspect current extension source/);
    assert.equal(detail.resources.find((resource) => resource.manifest.path === "references/guide.md")?.text, "SAFE LIVE GUIDE");
    assert.equal(fs.existsSync(fixture.blobs), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("live detail preserves the full support manifest when source disappears mid-inspection", () => {
  const fixture = temporaryFixture("spaghedag-extensions-live-diverge-");
  const bundle = path.join(fixture.project, ".spaghedag/skills/diverge");
  const skillRoot = path.dirname(bundle);
  const originalReaddir = fs.readdirSync;
  let rootReads = 0;
  try {
    write(fixture.project, ".spaghedag/skills/diverge/SKILL.md", skill(
      "diverge",
      "Inspect a disappearing live extension source.",
      "Read references/a.md.",
    ));
    write(fixture.project, ".spaghedag/skills/diverge/references/a.md", "SUPPORT");
    fs.readdirSync = ((directory: fs.PathLike, options?: unknown) => {
      if (path.resolve(String(directory)) === path.resolve(skillRoot)) {
        rootReads += 1;
        if (rootReads === 2) fs.rmSync(bundle, { recursive: true, force: true });
      }
      return (originalReaddir as (...args: unknown[]) => unknown)(directory, options) as never;
    }) as typeof fs.readdirSync;
    const first = resolveFixture(fixture, { frozen: false });
    const entry = first.entries.find((candidate) => candidate.name === "diverge")!;
    rootReads = 0;
    const detail = liveExtensionDetailView({
      cwd: fixture.project,
      projectTrusted: true,
      homeDir: fixture.home,
      adminRoot: fixture.admin,
      env: fixture.env,
      capturedAt: 123,
    }, entry.id);
    const supportManifest = detail.entry!.resources.filter((resource) => resource.kind !== "entry");
    assert.equal(detail.resources.length, supportManifest.length);
    assert.ok(detail.resources.every((resource) => resource.blockedReason));
    assert.ok(detail.diagnostics.some((warning) => warning.code === "EXTENSION_SOURCE_DIVERGED"));
  } finally {
    fs.readdirSync = originalReaddir;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("secure capture fails closed at catalog level when descriptor verification is unavailable", () => {
  const fixture = temporaryFixture("spaghedag-extensions-secure-capture-");
  try {
    write(fixture.project, ".spaghedag/skills/hidden/SKILL.md", skill(
      "hidden",
      "This body must not be read without secure descriptor capture.",
      "HIDDEN",
    ));
    const catalog = resolveFixture(fixture, {
      frozen: false,
      env: { ...fixture.env, SPAGHEDAG_TEST_DISABLE_SECURE_CAPTURE: "1" },
    });
    assert.deepEqual(catalog.entries, []);
    assert.deepEqual(catalog.warnings.map((warning) => warning.code), ["EXTENSION_SECURE_CAPTURE_UNAVAILABLE"]);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("argument expansion is single-pass, supports declared lowercase names, and leaves shell variables inert", () => {
  const expanded = expandExtensionArguments(
    "name=$name second=$second missing=<$missing> home=$HOME raw=$ARGUMENTS zero=$0",
    "\"Ada Lovelace\" '$HOME'",
    "claude-zero",
    ["name", "second", "missing"],
  );
  assert.equal(
    expanded.renderedBody,
    "name=Ada Lovelace second=$HOME missing=<> home=$HOME raw=\"Ada Lovelace\" '$HOME' zero=Ada Lovelace",
  );
  const inert = expandExtensionArguments("value=$name", "'$missing'", "kimi-zero", ["name", "missing"]);
  assert.equal(inert.renderedBody, "value=$missing");
  const escaped = expandExtensionArguments(
    "literal=\\$name real=$name raw=$ARGUMENTS",
    "value",
    "claude-zero",
    ["name"],
  );
  assert.equal(escaped.renderedBody, "literal=$name real=value raw=value");
});

test("official provider argument dialects expand only documented placeholders", () => {
  const codexRaw = "one two three four five six seven eight nine NAME=value name=lower";
  const codex = expandExtensionArguments(
    "$1|$9|$10|$0|$ARGUMENTS[0]|$ARGUMENTS|$ARGUMENTS_FILE|$NAME|$name|$$",
    codexRaw,
    "codex-one",
  );
  assert.equal(
    codex.renderedBody,
    `one|nine|$10|$0|$ARGUMENTS[0]|${codexRaw}|$ARGUMENTS_FILE|value|$name|$`,
  );

  const portable = expandExtensionArguments("Keep $1 and $ARGUMENTS literal.", "raw value", "raw-append");
  assert.equal(portable.renderedBody, "Keep $1 and $ARGUMENTS literal.\n\nARGUMENTS: raw value");

  const claude = expandExtensionArguments(
    String.raw`zero=$0 one=$1 named=$who single=\$1 unrelated=\$NOPE doubled=\\$1 raw=$ARGUMENTS`,
    "first second",
    "claude-zero",
    ["who"],
  );
  assert.equal(
    claude.renderedBody,
    String.raw`zero=first one=second named=first single=$1 unrelated=\$NOPE doubled=\\second raw=first second`,
  );

  const kimiSkill = expandExtensionArguments("$0|$1|$who", "first second", "kimi-zero", ["who"]);
  assert.equal(kimiSkill.renderedBody, "first|second|first");
  const kimiSkillBoundary = expandExtensionArguments("file=$ARGUMENTS_FILE", "first", "kimi-zero");
  assert.equal(kimiSkillBoundary.renderedBody, "file=$ARGUMENTS_FILE\n\nARGUMENTS: first");
  const kimiCommand = expandExtensionArguments(
    "raw=$ARGUMENTS positional=$0 file=$ARGUMENTS_FILE indexed=$ARGUMENTS[0]",
    "first second",
    "arguments-only",
  );
  assert.equal(
    kimiCommand.renderedBody,
    "raw=first second positional=$0 file=$ARGUMENTS_FILE indexed=$ARGUMENTS[0]",
  );
  const zcodeCommand = expandExtensionArguments("$1|$2|$3|$ARGUMENTS|$ARGUMENTS_FILE|pid=$$", "first second third", "zcode-one");
  assert.equal(zcodeCommand.renderedBody, "first|second|$3|first second third|$ARGUMENTS_FILE|pid=$$");
  const zcodeSkill = expandExtensionArguments("Keep $1.", "first", "raw-append");
  assert.equal(zcodeSkill.renderedBody, "Keep $1.\n\nARGUMENTS: first");
});

test("freeze, rendering, resource delivery, vendor placeholders, and reopen use only frozen blobs", () => {
  const fixture = temporaryFixture("spaghedag-extensions-freeze-");
  const database = path.join(fixture.root, "state.sqlite");
  try {
    const skillDirectory = path.join(fixture.project, ".spaghedag/skills/frozen");
    write(fixture.project, ".spaghedag/skills/frozen/SKILL.md", skill(
      "frozen",
      "Freeze extension bytes and render provider-neutral placeholders.",
      "ORIGINAL BODY at ${CLAUDE_SKILL_DIR}; project ${CLAUDE_PROJECT_DIR}; session ${CLAUDE_SESSION_ID}. Read references/a.md. Named=$name Home=$HOME",
      "arguments:\n  - name\n",
    ));
    write(fixture.project, ".spaghedag/skills/frozen/references/a.md", "ORIGINAL SUPPORT");
    write(fixture.project, ".spaghedag/skills/frozen/scripts/run.sh", "#!/bin/sh\nexit 0\n", 0o755);
    const catalog = resolveFixture(fixture, { frozen: true, taskId: "task-frozen" });
    const entry = catalog.entries.find((item) => item.name === "frozen")!;
    assert.equal(entry.support, "degraded");
    assert.equal(entry.resources.find((resource) => resource.kind === "script")?.delivery, "blocked");
    const records = resolveExtensionInvocations({
      catalog,
      prompt: "explicit frozen task",
      associationId: "turn-1",
      selection: {
        explicit: [{ extensionId: entry.id, argsRaw: "name=Rhea" }],
        implicit: "deny",
        expectedCatalogDigest: catalog.digest,
      },
      createdAt: 500,
      env: fixture.env,
    });
    fs.rmSync(skillDirectory, { recursive: true, force: true });

    const prepared = prepareExtensionDispatch({
      catalog,
      invocations: records,
      taskPrompt: "RAW OPERATOR PROMPT",
      nodeId: "model",
      provider: "kimi-api",
      model: "test-model",
      runtime: "legacy",
      implicit: "deny",
      env: fixture.env,
    });
    assert.match(prepared.prompt, /ORIGINAL BODY/);
    assert.match(prepared.prompt, /ORIGINAL SUPPORT/);
    assert.match(prepared.prompt, /Named=Rhea/);
    assert.match(prepared.prompt, /Home=\$HOME/);
    assert.match(prepared.prompt, new RegExp(`SPAGHEDAG_FROZEN_RESOURCE_ROOT:${entry.id}`));
    assert.match(prepared.prompt, /SPAGHEDAG_BOUND_PROJECT_ROOT/);
    assert.match(prepared.prompt, /SPAGHEDAG_UNSUPPORTED_VENDOR_VARIABLE:CLAUDE_SESSION_ID/);
    assert.equal(prepared.prompt.includes(fixture.root), false);
    assert.equal(prepared.event.candidateIds.length, 0);
    assert.deepEqual(prepared.event.selectedIds, [entry.id]);
    assert.equal(prepared.event.ambientRuntimeControl, "controlled");

    const claudePrepared = prepareExtensionDispatch({
      catalog,
      invocations: records,
      taskPrompt: "RAW OPERATOR PROMPT",
      nodeId: "model",
      provider: "claude",
      model: "sonnet",
      runtime: "acp",
      implicit: "deny",
      env: fixture.env,
    });
    assert.equal(claudePrepared.event.ambientRuntimeControl, "controlled");
    assert.match(claudePrepared.event.ambientRuntimeReason, /empty filesystem settingSources/i);

    const codexPrepared = prepareExtensionDispatch({
      catalog,
      invocations: records,
      taskPrompt: "RAW OPERATOR PROMPT",
      nodeId: "model",
      provider: "codex",
      model: "gpt-5.6-terra",
      runtime: "acp",
      implicit: "deny",
      env: fixture.env,
    });
    assert.equal(codexPrepared.event.ambientRuntimeControl, "uncontrolled");

    const taskId = randomUUID();
    const run = runRecord(taskId, catalog, records);
    const detail = extensionDetailView(run, entry.id, fixture.env);
    assert.match(detail.entryText ?? "", /ORIGINAL BODY/);
    assert.equal(detail.resources.find((resource) => resource.manifest.path === "references/a.md")?.text, "ORIGINAL SUPPORT");
    assert.match(
      detail.resources.find((resource) => resource.manifest.kind === "script")?.blockedReason ?? "",
      /not delivered or auto-executed.*live workspace access/i,
    );

    const store = new DurableStore(database);
    store.saveRun(run);
    store.close();
    const reopened = new DurableStore(database);
    assert.deepEqual(reopened.getRun(taskId)?.extensions, catalog);
    assert.deepEqual(reopened.getRun(taskId)?.extensionInvocations, records);
    reopened.close();
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("implicit selection is conservative, capped at two, re-evaluated, and deny suppresses catalog metadata", () => {
  const fixture = temporaryFixture("spaghedag-extensions-implicit-");
  try {
    for (const name of ["alpha-audit", "beta-audit", "gamma-audit"]) {
      write(fixture.config, `spaghedag/skills/${name}/SKILL.md`, skill(
        name,
        `Perform ${name} package integrity validation and release verification.`,
        `SECRET BODY ${name}`,
        `whenToUse: Perform ${name} package integrity validation and release verification.\n`,
      ));
    }
    const catalog = resolveFixture(fixture, { frozen: true });
    const records = resolveExtensionInvocations({
      catalog,
      prompt: "Run alpha-audit, beta-audit, and gamma-audit.",
      associationId: "implicit-turn",
      selection: { explicit: [], implicit: "allow" },
      env: fixture.env,
    });
    assert.equal(records.length, 2);
    assert.ok(records.every((record) => record.activation === "implicit"));

    const denied = prepareExtensionDispatch({
      catalog,
      invocations: [],
      taskPrompt: "An unrelated operator prompt",
      nodeId: "model",
      provider: "codex",
      model: "test-model",
      runtime: "acp",
      implicit: "deny",
      env: fixture.env,
    });
    assert.deepEqual(denied.event.candidateIds, []);
    assert.deepEqual(denied.event.omittedIds, []);
    for (const name of ["alpha-audit", "beta-audit", "gamma-audit"]) {
      assert.equal(denied.prompt.includes(name), false);
      assert.equal(denied.prompt.includes(`SECRET BODY ${name}`), false);
    }
    assert.throws(
      () => resolveExtensionInvocations({
        catalog,
        prompt: "stale",
        associationId: "stale",
        selection: {
          explicit: [],
          implicit: "deny",
          expectedCatalogDigest: "f".repeat(64),
        },
        env: fixture.env,
      }),
      (error) => error instanceof ExtensionContractError && error.code === "EXTENSION_CATALOG_STALE",
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("unsafe bundles and dynamic shell fail closed without partial activation", () => {
  const fixture = temporaryFixture("spaghedag-extensions-invalid-");
  const outside = path.join(fixture.root, "outside.txt");
  try {
    fs.writeFileSync(outside, "escape");
    write(fixture.project, ".spaghedag/skills/symlink/SKILL.md", skill(
      "symlink",
      "Exercise resource containment validation.",
      "Read references/escape.txt.",
    ));
    fs.mkdirSync(path.join(fixture.project, ".spaghedag/skills/symlink/references"), { recursive: true });
    fs.symlinkSync(outside, path.join(fixture.project, ".spaghedag/skills/symlink/references/escape.txt"));
    write(fixture.project, ".spaghedag/skills/shell/SKILL.md", skill(
      "shell",
      "Exercise disabled dynamic shell behavior.",
      "Context: !`git diff` must never execute during discovery.",
      "shell: bash\n",
    ));
    write(fixture.project, ".spaghedag/skills/huge/SKILL.md", skill(
      "huge",
      "Exercise whole-file extension limits.",
      "X".repeat(2_000),
    ));
    const catalog = resolveFixture(fixture, {
      frozen: true,
      limits: { maxEntryBytes: 1_000 },
    });
    const symlink = catalog.entries.find((entry) => entry.name === "symlink")!;
    const shellEntry = catalog.entries.find((entry) => entry.name === "shell")!;
    const huge = catalog.entries.find((entry) => entry.displayPath.includes("/huge/SKILL.md"))!;
    assert.equal(symlink.valid, false);
    assert.ok(symlink.warnings.some((warning) => warning.code === "EXTENSION_RESOURCE_SYMLINK_BLOCKED"));
    assert.equal(shellEntry.valid, false);
    assert.equal(shellEntry.support, "unsupported");
    assert.ok(shellEntry.warnings.some((warning) => warning.code === "EXTENSION_DYNAMIC_SHELL_DISABLED"));
    assert.equal(huge.valid, false);
    assert.equal(huge.entrySha256, "0".repeat(64));
    assert.ok(huge.warnings.some((warning) => warning.code === "EXTENSION_FILE_TOO_LARGE"));
    for (const entry of [symlink, shellEntry, huge]) {
      assert.throws(() => resolveExtensionInvocations({
        catalog,
        prompt: "explicit",
        associationId: entry.name,
        selection: { explicit: [{ extensionId: entry.id }], implicit: "deny" },
        env: fixture.env,
      }), ExtensionContractError);
    }
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("descriptor capture rejects nested-directory swaps before outside bytes reach CAS", () => {
  const fixture = temporaryFixture("spaghedag-extensions-race-");
  const resource = path.join(fixture.project, ".spaghedag/skills/race/references/value.txt");
  const references = path.dirname(resource);
  const moved = `${references}-original`;
  const outsideBytes = "OUTSIDE!";
  const outside = path.join(fixture.project, "value.txt");
  const originalOpen = fs.openSync;
  let swapped = false;
  try {
    write(fixture.project, ".spaghedag/skills/race/SKILL.md", skill(
      "race",
      "Reject a nested bundle directory swap.",
      "Read references/value.txt.",
    ));
    write(fixture.project, ".spaghedag/skills/race/references/value.txt", "SAFEFILE");
    fs.writeFileSync(outside, outsideBytes);
    fs.openSync = ((filePath, flags, mode?) => {
      if (!swapped && path.resolve(String(filePath)) === path.resolve(resource)) {
        swapped = true;
        fs.renameSync(references, moved);
        fs.symlinkSync(fixture.project, references, "dir");
      }
      return mode === undefined
        ? originalOpen(filePath, flags)
        : originalOpen(filePath, flags, mode);
    }) as typeof fs.openSync;
    const catalog = resolveFixture(fixture, { frozen: true, taskId: "race" });
    const entry = catalog.entries.find((candidate) => candidate.name === "race")!;
    assert.equal(swapped, true);
    assert.equal(entry.valid, false);
    assert.ok(entry.warnings.some((warning) =>
      warning.code === "EXTENSION_FILE_CHANGED" || warning.code === "EXTENSION_PATH_ESCAPE"));
    assert.equal(fs.existsSync(path.join(fixture.blobs, hash(outsideBytes))), false);
    assert.equal(JSON.stringify(catalog).includes(outsideBytes), false);
  } finally {
    fs.openSync = originalOpen;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("nested command entry capture cannot be redirected to another in-project file", () => {
  const fixture = temporaryFixture("spaghedag-extensions-command-race-");
  const command = path.join(fixture.project, ".claude/commands/frontend/component.md");
  const frontend = path.dirname(command);
  const moved = `${frontend}-original`;
  const outsideDirectory = path.join(fixture.project, "elsewhere");
  const outsideBytes = "EVIL-COMMAND";
  const originalOpen = fs.openSync;
  let swapped = false;
  try {
    write(fixture.project, ".claude/commands/frontend/component.md", "SAFE-COMMAND");
    write(outsideDirectory, "component.md", outsideBytes);
    fs.openSync = ((filePath, flags, mode?) => {
      if (!swapped && path.resolve(String(filePath)) === path.resolve(command)) {
        swapped = true;
        fs.renameSync(frontend, moved);
        fs.symlinkSync(outsideDirectory, frontend, "dir");
      }
      return mode === undefined
        ? originalOpen(filePath, flags)
        : originalOpen(filePath, flags, mode);
    }) as typeof fs.openSync;
    const catalog = resolveFixture(fixture, { frozen: true, taskId: "command-race" });
    const entry = catalog.entries.find((candidate) => candidate.name === "component")!;
    assert.equal(swapped, true);
    assert.equal(entry.valid, false);
    assert.equal(fs.existsSync(path.join(fixture.blobs, hash(outsideBytes))), false);
    assert.equal(JSON.stringify(catalog).includes(outsideBytes), false);
  } finally {
    fs.openSync = originalOpen;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("bundle traversal and portable-path limits bound empty directories and reject backslashes", () => {
  const fixture = temporaryFixture("spaghedag-extensions-bounds-");
  try {
    write(fixture.project, ".spaghedag/skills/deep/SKILL.md", skill(
      "deep",
      "Reject an excessively deep resource tree.",
      "DEEP",
    ));
    let deep = path.join(fixture.project, ".spaghedag/skills/deep/references");
    for (let index = 0; index < 18; index += 1) deep = path.join(deep, `d${index}`);
    fs.mkdirSync(deep, { recursive: true });
    write(fixture.project, ".spaghedag/skills/fanout/SKILL.md", skill(
      "fanout",
      "Reject unbounded empty-directory fanout.",
      "FANOUT",
    ));
    const fanout = path.join(fixture.project, ".spaghedag/skills/fanout/references");
    for (let index = 0; index < 2_005; index += 1) {
      fs.mkdirSync(path.join(fanout, `d${String(index).padStart(4, "0")}`), { recursive: true });
    }
    write(fixture.project, ".spaghedag/skills/alphabet/SKILL.md", skill(
      "alphabet",
      "Reject resource names outside the public path alphabet.",
      "ALPHABET",
    ));
    write(fixture.project, ".spaghedag/skills/alphabet/references/bad\\name.md", "BAD");
    const catalog = resolveFixture(fixture, { frozen: false, projectTrusted: false });
    assert.ok(catalog.entries.find((entry) => entry.name === "deep")?.warnings.some((warning) =>
      warning.code === "EXTENSION_RESOURCE_PATH_LIMIT"));
    assert.ok(catalog.entries.find((entry) => entry.name === "fanout")?.warnings.some((warning) =>
      warning.code === "EXTENSION_BUNDLE_SCAN_LIMIT"));
    const alphabet = catalog.entries.find((entry) => entry.name === "alphabet")!;
    assert.equal(alphabet.valid, false);
    assert.ok(alphabet.warnings.some((warning) => warning.code === "EXTENSION_PATH_ALPHABET_INVALID"));
    assert.equal(alphabet.resources.some((resource) => resource.path.includes("\\")), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("extension export is hash-verified, bounded, portable only when complete, and path-free on failure", () => {
  const fixture = temporaryFixture("spaghedag-extensions-export-");
  try {
    write(fixture.config, "spaghedag/skills/export-proof/SKILL.md", skill(
      "export-proof",
      "Export frozen extension evidence safely.",
      "EXPORT BODY",
    ));
    const catalog = resolveFixture(fixture, { frozen: true, taskId: "export" });
    const entry = catalog.entries.find((candidate) => candidate.name === "export-proof")!;
    const invocations = resolveExtensionInvocations({
      catalog,
      prompt: "export",
      associationId: "export-turn",
      selection: { explicit: [{ extensionId: entry.id }], implicit: "deny" },
      env: fixture.env,
    });
    const run = runRecord("export-run", catalog, invocations);
    const complete = extensionExportSnapshot(run, fixture.env);
    assert.equal(complete.coverage, "complete");
    assert.equal(complete.portable, true);
    assert.ok(complete.blobs.length >= 2);
    const bounded = extensionExportSnapshot(run, fixture.env, 1);
    assert.equal(bounded.coverage, "partial");
    assert.equal(bounded.portable, false);
    fs.unlinkSync(path.join(fixture.blobs, entry.bodySha256));
    fs.unlinkSync(path.join(fixture.blobs, entry.entrySha256));
    assert.throws(
      () => extensionDetailView(run, entry.id, fixture.env),
      (error) => error instanceof ExtensionContractError
        && error.code === "EXTENSION_BLOB_UNAVAILABLE"
        && !error.message.includes(fixture.root),
    );
    const missing = extensionExportSnapshot(run, fixture.env);
    assert.equal(missing.coverage, "partial");
    assert.ok(missing.omitted.some((omitted) => omitted.sha256 === entry.bodySha256));
    assert.equal(JSON.stringify(missing).includes(fixture.root), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("graph mounts use stable frozen IDs and legacy views remain explicitly unfrozen", () => {
  const fixture = temporaryFixture("spaghedag-extensions-graph-");
  try {
    write(fixture.config, "spaghedag/skills/graph-helper/SKILL.md", skill(
      "graph-helper",
      "Assist an exact graph node with package verification.",
      "GRAPH BODY",
    ));
    const catalog = resolveFixture(fixture, { frozen: true, taskId: "graph-task" });
    const entry = catalog.entries.find((item) => item.name === "graph-helper")!;
    const graph: Graph = {
      id: "graph",
      name: "Graph",
      nodes: [{
        id: "model",
        type: "model",
        label: "Model",
        config: {
          provider: "codex",
          model: "test",
          extensionIds: [entry.id],
          extensionArgs: { [entry.id]: "graph args" },
          implicitExtensions: "deny",
        },
        position: { x: 0, y: 0 },
      }],
      edges: [],
    };
    const mounted = resolveGraphExtensionInvocations({
      catalog,
      graph,
      prompt: "graph task",
      taskId: "graph-task",
      env: fixture.env,
    });
    assert.deepEqual(mounted.byNode.model, [mounted.invocations[0]?.invocationId]);
    assert.match(mounted.invocations[0]?.reason ?? "", /Graph node model/);
    assert.equal(mounted.invocations[0]?.argsSha256, hash("graph args"));
    assert.throws(() => resolveGraphExtensionInvocations({
      catalog,
      graph: {
        ...graph,
        nodes: [{
          ...graph.nodes[0]!,
          config: {
            ...graph.nodes[0]!.config,
            extensionIds: [`ext_${"f".repeat(64)}`],
            extensionArgs: {},
          },
        }],
      },
      prompt: "graph task",
      taskId: "graph-task",
      env: fixture.env,
    }), (error) => error instanceof ExtensionContractError && error.code === "EXTENSION_NOT_FOUND");
    assert.throws(() => resolveGraphExtensionInvocations({
      catalog,
      graph: {
        ...graph,
        nodes: [{
          ...graph.nodes[0]!,
          config: { ...graph.nodes[0]!.config, extensionArgs: { [`ext_${"f".repeat(64)}`]: "orphan" } },
        }],
      },
      prompt: "graph task",
      taskId: "graph-task",
      env: fixture.env,
    }), (error) => error instanceof ExtensionContractError && error.code === "EXTENSION_GRAPH_ARGUMENTS_INVALID");

    const taskExplicit = resolveExtensionInvocations({
      catalog,
      prompt: "turn",
      associationId: "turn-explicit",
      selection: { explicit: [{ extensionId: entry.id, argsRaw: "turn args" }], implicit: "deny" },
      env: fixture.env,
    });
    const overlapRun = runRecord("graph-overlap", catalog, [...taskExplicit, ...mounted.invocations]);
    overlapRun.graph = graph;
    overlapRun.activeExtensionInvocationIds = taskExplicit.map((record) => record.invocationId);
    overlapRun.graphExtensionInvocationIds = mounted.byNode;
    const selected = invocationRecordsForNode(overlapRun, "model");
    assert.equal(selected.length, 1);
    assert.equal(selected[0]?.argsSha256, hash("graph args"));

    const nestedGraph: Graph = {
      ...graph,
      nodes: [
        { ...graph.nodes[0]!, id: "a", config: { ...graph.nodes[0]!.config, extensionArgs: { [entry.id]: "A" } } },
        { ...graph.nodes[0]!, id: "a/b", config: { ...graph.nodes[0]!.config, extensionArgs: { [entry.id]: "B" } } },
      ],
    };
    const nested = resolveGraphExtensionInvocations({
      catalog,
      graph: nestedGraph,
      prompt: "nested",
      taskId: "nested-task",
      turnId: "turn-1",
      env: fixture.env,
    });
    const nestedRun = runRecord("nested-task", catalog, nested.invocations);
    nestedRun.graph = nestedGraph;
    nestedRun.activeExtensionInvocationIds = [];
    nestedRun.graphExtensionInvocationIds = nested.byNode;
    assert.equal(invocationRecordsForNode(nestedRun, "a/b/worker")[0]?.argsSha256, hash("B"));
    const nextTurn = resolveGraphNodeExtensionInvocations({
      catalog,
      graph: nestedGraph,
      nodeId: "a/b/worker",
      prompt: "next",
      taskId: "nested-task",
      turnId: "turn-2",
      env: fixture.env,
    });
    const nextTurnRetry = resolveGraphNodeExtensionInvocations({
      catalog,
      graph: nestedGraph,
      nodeId: "a/b/worker",
      prompt: "next",
      taskId: "nested-task",
      turnId: "turn-2",
      env: fixture.env,
    });
    assert.notEqual(nextTurn.invocations[0]?.invocationId, nested.invocations.find((record) =>
      record.associationId.includes(":a/b"))?.invocationId);
    assert.equal(nextTurnRetry.invocations[0]?.invocationId, nextTurn.invocations[0]?.invocationId);

    const legacy = runRecord("legacy");
    assert.equal(emptyExtensionCatalogView(legacy).frozen, false);
    assert.equal(extensionCatalogView(legacy).warnings[0]?.code, "EXTENSION_LEGACY_TASK_UNFROZEN");
    assert.equal(extensionInvocationsView(legacy).frozen, false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
