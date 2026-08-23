import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { capabilitiesFor, classifyTask, rankModels } from "./capabilities.js";
import { DurableStore } from "./durableStore.js";
import {
  consolidateKnowledgeEntry,
  finalizeRunObservations,
  knowledgeSimilarity,
  modelCompetence,
  parseComparisonScores,
  parseReflectionEntries,
  recordComparison,
  recordModelObservation,
  shouldRunComparison,
  workContextFor,
} from "./learning.js";
import { installDurableStoreForTests, listModelObservations } from "./store.js";
import type { KnowledgeEntry, ModelCompetence, ModelObservation, ProviderId, ProviderInfo, RunRecord } from "./types.js";

test("structured comparison and reflection records reject surrounding prose safely", () => {
  const comparison = parseComparisonScores(`Analysis first.
<comparison>{"winner":"glm/glm-5.3","scores":[
  {"provider":"glm","model":"glm-5.3","score":91,"reason":"strong patch"},
  {"provider":"codex","model":"gpt-5.6-sol","score":0.84,"reason":"strong verification"}
]}</comparison>`);
  assert.equal(comparison.winner, "glm/glm-5.3");
  assert.deepEqual(comparison.scores.map((item) => item.score), [0.91, 0.84]);

  const reflection = parseReflectionEntries(`<memories>{"entries":[
    {"title":"Prefer GLM for mechanical refactors","body":"Two judged comparisons support this only for text-code execution.","kind":"model-insight","tags":["text-code"],"confidence":0.78}
  ]}</memories>`);
  assert.equal(reflection.length, 1);
  assert.equal(reflection[0]?.kind, "model-insight");
  assert.equal(reflection[0]?.confidence, 0.78);
});

test("comparison ballots are bounded, provider-valid, and identity-unique", () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    provider: index === 0 ? "invented" : "glm",
    model: index < 3 ? "glm-5.3" : `candidate-${index}`,
    score: 80,
  }));
  const parsed = parseComparisonScores(`<comparison>${JSON.stringify({ scores: rows })}</comparison>`);
  assert.equal(parsed.scores.some((item) => item.provider === ("invented" as ProviderId)), false);
  assert.equal(parsed.scores.filter((item) => item.model === "glm-5.3").length, 1);
  assert.ok(parsed.scores.length <= 32);
});

test("comparison evidence is closed over the candidates actually shown to the judge", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-comparison-ledger-"));
  const store = new DurableStore(path.join(directory, "learning.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const task = classifyTask("Compare two implementations of a TypeScript refactor");
    const context = workContextFor({ projectKey: "/workspace/example", task, text: "Compare server implementations", stage: "verify" });
    const glm = capabilitiesFor("glm").find((profile) => profile.id === "glm-5.3");
    const codex = capabilitiesFor("codex").find((profile) => profile.id === "gpt-5.6-sol");
    assert.ok(glm && codex);
    recordComparison({
      runId: "comparison-run",
      nodeId: "judge",
      projectKey: "/workspace/example",
      task,
      context,
      stage: "verify",
      candidates: [
        { selected: { profile: glm, score: 8, reasons: ["visible candidate"] }, output: "A" },
        { selected: { profile: codex, score: 9, reasons: ["visible candidate"] }, output: "B" },
      ],
      judgeOutput: `<comparison>{"winner":"phantom/made-up","scores":[
        {"provider":"glm","model":"glm-5.3","score":0.8},
        {"provider":"codex","model":"gpt-5.6-sol","score":0.9},
        {"provider":"claude","model":"phantom","score":1}
      ]}</comparison>`,
    });
    const observations = listModelObservations();
    assert.deepEqual(
      observations.map((item) => `${item.provider}/${item.model}`).sort(),
      ["codex/gpt-5.6-sol", "glm/glm-5.3"],
    );
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a graph hint cannot bypass comparison cost policy", () => {
  const lowValue = { recommended: false, value: 0.08, reason: "simple task", uncertainModels: ["glm/glm-5.3"] };
  assert.equal(shouldRunComparison("auto", true, lowValue), false);
  assert.equal(shouldRunComparison("always", undefined, lowValue), true);
  assert.equal(shouldRunComparison("never", undefined, { ...lowValue, recommended: true }), false);
});

test("generated memories consolidate into addenda and keep outcome tallies", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-consolidation-"));
  const database = path.join(directory, "learning.sqlite");
  const store = new DurableStore(database);
  const restore = installDurableStoreForTests(store);
  try {
    const task = classifyTask("Fix the websocket retry bug in server/src/acp/runtime.ts");
    const context = workContextFor({
      projectKey: "/workspace/example",
      task,
      text: "Fix server/src/acp/runtime.ts",
      stage: "execute",
    });
    const first = consolidateKnowledgeEntry({
      scope: "project",
      projectKey: "/workspace/example",
      kind: "lesson",
      title: "ACP retries need a bounded backoff",
      body: "The first run succeeded after bounding retries.",
      tags: ["bug-fix", "server"],
      confidence: 0.8,
      consolidationKey: "lesson:acp-retry",
      context,
      outcome: "success",
      sourceRunId: "run-1",
    });
    const second = consolidateKnowledgeEntry({
      scope: "project",
      projectKey: "/workspace/example",
      kind: "lesson",
      title: "Bound ACP retry backoff",
      body: "A later run failed when the provider ignored cancellation; preserve the abort check.",
      tags: ["bug-fix", "cancellation"],
      confidence: 0.7,
      consolidationKey: "lesson:acp-retry",
      context,
      outcome: "failure",
      sourceRunId: "run-2",
    });

    assert.equal(second.action, "updated");
    assert.equal(second.entry.id, first.entry.id);
    assert.equal(second.entry.evidence?.occurrences, 2);
    assert.equal(second.entry.evidence?.successes, 1);
    assert.equal(second.entry.evidence?.failures, 1);
    assert.equal(second.entry.evidence?.successRate, 0.5);
    assert.equal(second.entry.evidence?.addenda.length, 1);
    assert.equal(second.entry.evidence?.addenda[0]?.sourceRunId, "run-2");
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("context matching uses tool paths and does not merge unrelated memories", () => {
  const task = classifyTask("Refactor the project UI");
  const concrete = workContextFor({
    projectKey: "/workspace/example",
    task,
    text: "Refactor the project",
    toolEvidence: [{ path: "/workspace/example/web/src/components/RunConsole.tsx" }],
    stage: "execute",
  });
  assert.equal(concrete.projectArea, "web");
  assert.equal(concrete.projectAreaSource, "tool-evidence");

  const isolated = workContextFor({
    projectKey: "/workspace/original-project",
    projectRoot: "/managed/fanout/task/branch-a",
    task,
    text: "Refactor the current branch",
    toolEvidence: [{ path: "/managed/fanout/task/branch-a/server/src/engine.ts" }],
    stage: "execute",
  });
  assert.equal(isolated.projectArea, "server");
  assert.equal(isolated.projectAreaSource, "tool-evidence");

  const close = knowledgeSimilarity(
    { title: "Project switcher behavior", body: "Keep the active folder visible.", tags: ["frontend-ui"], context: concrete },
    { title: "Project switcher behavior", body: "Show the selected working folder.", tags: ["frontend-ui"], context: concrete },
  );
  const unrelated = knowledgeSimilarity(
    { title: "Project switcher behavior", body: "Keep the active folder visible.", tags: ["frontend-ui"], context: concrete },
    { title: "SQLite migration recovery", body: "Repair a database after restart.", tags: ["data-database"] },
  );
  assert.ok(close > unrelated);
  assert.ok(close >= 0.6);
});

test("capability evidence is scoped by project area and retains cross-project backoff", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-context-ledger-"));
  const store = new DurableStore(path.join(directory, "learning.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const base = {
      nodeId: "execute",
      provider: "glm" as const,
      model: "glm-5.3",
      taskKind: "text-code",
      taskCategory: "refactor",
      taskCategories: ["refactor"],
      stage: "execute",
      effort: "high",
      durationMs: 1_000,
      inputTokens: 100,
      outputTokens: 200,
    };
    recordModelObservation({ ...base, runId: "server-ok", projectKey: "/workspace/example", projectArea: "server", status: "ok" });
    recordModelObservation({
      ...base,
      runId: "server-demand-limit",
      projectKey: "/workspace/example",
      projectArea: "server",
      status: "limit",
      note: "provider demand window is temporarily unavailable",
    });
    recordModelObservation({ ...base, runId: "web-fail", projectKey: "/workspace/example", projectArea: "web", status: "error" });
    recordModelObservation({ ...base, runId: "other-ok", projectKey: "/workspace/other", projectArea: "server", status: "ok" });

    const row = modelCompetence({
      projectKey: "/workspace/example",
      taskKind: "text-code",
      taskCategory: "refactor",
      taskCategories: ["refactor"],
      projectArea: "server",
      effort: "high",
      stage: "execute",
    })[0];
    assert.ok(row);
    assert.equal(row.exactSamples, 1);
    assert.equal(row.projectSamples, 1);
    assert.equal(row.crossProjectSamples, 1);
    assert.equal(row.samples, 2, "unclassified errors and demand limits must remain ledger evidence, not competence samples");
    assert.equal(row.failures, 0);
    assert.ok(row.successRate > 0.5, "confirmed answers should contribute while unclassified harness failures remain neutral");
    assert.ok(row.successHigh - row.successLow > 0.2, "sparse confirmed observations must retain visible uncertainty");
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only a failure known to come from a model answer affects competence", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-outcome-cause-"));
  const store = new DurableStore(path.join(directory, "learning.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const base = {
      nodeId: "verify",
      projectKey: "/workspace/example",
      provider: "claude" as const,
      model: "sonnet",
      taskKind: "review",
      taskCategory: "code-review",
      projectArea: "server",
      stage: "verify",
      durationMs: 500,
      inputTokens: 50,
      outputTokens: 20,
    };
    recordModelObservation({ ...base, runId: "answered", status: "ok", outcomeCause: "model-answered" });
    recordModelObservation({ ...base, runId: "malformed-answer", status: "error", outcomeCause: "model-answered" });
    recordModelObservation({ ...base, runId: "broken-harness", status: "error", outcomeCause: "harness-config" });
    const row = modelCompetence({
      projectKey: base.projectKey,
      taskKind: base.taskKind,
      taskCategory: base.taskCategory,
      projectArea: base.projectArea,
      stage: base.stage,
    })[0];
    assert.ok(row);
    assert.equal(row.samples, 2);
    assert.equal(row.successes, 1);
    assert.equal(row.failures, 1);
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("finalizeRunObservations stamps the run outcome on every row and counts them", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-finalize-outcome-"));
  const store = new DurableStore(path.join(directory, "learning.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const base = {
      nodeId: "execute",
      provider: "glm" as const,
      model: "glm-5.3",
      projectKey: "/workspace/example",
      taskKind: "text-code",
      taskCategory: "refactor",
      stage: "execute",
      durationMs: 1_000,
      inputTokens: 100,
      outputTokens: 200,
    };
    recordModelObservation({ ...base, runId: "advisory-run", status: "ok" });
    recordModelObservation({ ...base, runId: "advisory-run", nodeId: "judge", stage: "judge", status: "ok" });
    recordModelObservation({ ...base, runId: "delivered-run", status: "ok" });

    const updated = finalizeRunObservations("advisory-run", "advisory");
    assert.equal(updated, 2, "only the named run's observations are rewritten");
    const stamped = listModelObservations({ runId: "advisory-run" });
    assert.equal(stamped.length, 2);
    assert.ok(stamped.every((observation) => observation.runOutcome === "advisory"));
    assert.ok(listModelObservations({ runId: "delivered-run" }).every((observation) => observation.runOutcome === undefined));
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("annotate-style finalization records its reason so corrections are never silent", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-annotate-outcome-"));
  const store = new DurableStore(path.join(directory, "learning.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    recordModelObservation({
      runId: "annotated-run",
      nodeId: "execute",
      provider: "glm" as const,
      model: "glm-5.3",
      projectKey: "/workspace/example",
      taskKind: "text-code",
      stage: "execute",
      status: "ok",
      durationMs: 1_000,
      inputTokens: 100,
      outputTokens: 200,
    });
    finalizeRunObservations("annotated-run", "needs_operator", {
      reason: "Run ended in operator decisions; correcting competence evidence per audit.",
    });
    const [observation] = listModelObservations({ runId: "annotated-run" });
    assert.ok(observation);
    assert.equal(observation.runOutcome, "needs_operator");
    assert.equal(observation.annotations?.length, 1);
    assert.equal(observation.annotations?.[0]?.outcome, "needs_operator");
    assert.match(observation.annotations?.[0]?.reason ?? "", /operator decisions/);
    assert.ok(typeof observation.annotations?.[0]?.at === "number");
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("advisory-run ok observations count as neutral competence evidence", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-advisory-outcome-"));
  const store = new DurableStore(path.join(directory, "learning.sqlite"));
  const restore = installDurableStoreForTests(store);
  try {
    const base = {
      nodeId: "execute",
      provider: "glm" as const,
      model: "glm-5.3",
      projectKey: "/workspace/example",
      taskKind: "text-code",
      taskCategory: "refactor",
      projectArea: "server",
      stage: "execute",
      durationMs: 1_000,
      inputTokens: 100,
      outputTokens: 200,
    };
    recordModelObservation({ ...base, runId: "delivered-a", status: "ok" });
    recordModelObservation({ ...base, runId: "delivered-b", status: "ok" });
    recordModelObservation({ ...base, runId: "advisory-run", status: "ok" });
    finalizeRunObservations("advisory-run", "advisory");

    const row = modelCompetence({
      projectKey: base.projectKey,
      taskKind: base.taskKind,
      taskCategory: base.taskCategory,
      projectArea: base.projectArea,
      stage: base.stage,
    })[0];
    assert.ok(row);
    assert.equal(row.samples, 2, "advisory runs are ledger evidence, not competence samples");
    assert.equal(row.successes, 2);
    assert.equal(row.failures, 0);

    finalizeRunObservations("delivered-a", "needs_operator");
    const discounted = modelCompetence({
      projectKey: base.projectKey,
      taskKind: base.taskKind,
      taskCategory: base.taskCategory,
      projectArea: base.projectArea,
      stage: base.stage,
    })[0];
    assert.ok(discounted);
    assert.equal(discounted.samples, 1, "needs_operator is discounted exactly like advisory");
  } finally {
    restore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("knowledge and model evidence survive a durable-store reopen", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "spaghedag-learning-"));
  const database = path.join(directory, "learning.sqlite");
  const entry: KnowledgeEntry = {
    id: "knowledge-1",
    scope: "project",
    projectKey: "/workspace/example",
    kind: "comparison",
    title: "GLM and Codex comparison",
    body: "A bounded comparison record.",
    tags: ["text-code"],
    links: [],
    confidence: 0.82,
    status: "active",
    createdAt: 10,
    updatedAt: 10,
  };
  const observation: ModelObservation = {
    id: "observation-1",
    runId: "run-1",
    nodeId: "experiment",
    projectKey: "/workspace/example",
    provider: "glm",
    model: "glm-5.3",
    taskKind: "text-code",
    stage: "propose",
    status: "ok",
    durationMs: 500,
    inputTokens: 100,
    outputTokens: 200,
    quality: 0.91,
    comparisonId: "comparison-1",
    createdAt: 10,
  };
  const run: RunRecord = {
    id: "forked-run",
    graphId: "learning",
    graph: { id: "learning", name: "Learning", nodes: [], edges: [] },
    prompt: "continue in a worktree",
    cwd: "/managed/worktrees/forked-run",
    learningProjectKey: "/workspace/example",
    status: "stopped",
    events: [],
    finalOutput: "",
    totalUsage: { inputTokens: 0, outputTokens: 0 },
    startedAt: 10,
  };

  const first = new DurableStore(database);
  first.saveKnowledgeEntry(entry);
  first.saveModelObservation(observation);
  first.saveRun(run);
  first.close();

  const reopened = new DurableStore(database);
  assert.deepEqual(reopened.getKnowledgeEntry(entry.id), entry);
  assert.deepEqual(reopened.listKnowledgeEntries({ projectKey: entry.projectKey }), [entry]);
  assert.deepEqual(reopened.listModelObservations({ projectKey: entry.projectKey }), [observation]);
  assert.equal(reopened.getRun(run.id)?.learningProjectKey, "/workspace/example");
  assert.equal(reopened.getRun(run.id)?.cwd, "/managed/worktrees/forked-run");
  reopened.close();
  rmSync(directory, { recursive: true, force: true });
});

test("learned evidence is bounded and never removes an eligible model", () => {
  const providerIds: ProviderId[] = ["glm", "codex"];
  const providers: ProviderInfo[] = providerIds.map((id) => {
    const modelProfiles = capabilitiesFor(id);
    return {
      id,
      configured: true,
      models: modelProfiles.map((profile) => profile.id),
      reasoningLevels: [...new Set(modelProfiles.flatMap((profile) => profile.reasoningLevels))],
      modelProfiles,
    };
  });
  const schedules = providerIds.map((provider) => ({ provider, active: 0, queued: 0, maxConcurrent: 2, available: true }));
  const learned: ModelCompetence[] = [{
    provider: "glm",
    model: "glm-5.3",
    taskKind: "text-code",
    taskCategory: "refactor",
    projectArea: "server",
    stage: "execute",
    effort: "high",
    samples: 500,
    exactSamples: 500,
    successes: 0,
    failures: 500,
    projectSamples: 500,
    crossProjectSamples: 0,
    effectiveSamples: 500,
    judgedSamples: 500,
    comparisons: 500,
    successRate: 0,
    successLow: 0,
    successHigh: 0,
    quality: 0,
    confidence: 1,
    adjustment: -100,
    averageDurationMs: 0,
    averageTokens: 0,
  }];
  const ranked = rankModels({
    providers,
    schedule: schedules,
    task: classifyTask("Implement a TypeScript refactor across the repository"),
    stage: "execute",
    strategy: "quality",
    learned,
  });
  const glm = ranked.find((item) => item.profile.provider === "glm" && item.profile.id === "glm-5.3");
  assert.ok(glm, "negative evidence must not eject GLM from the candidate set");
  const baseline = rankModels({
    providers,
    schedule: schedules,
    task: classifyTask("Implement a TypeScript refactor across the repository"),
    stage: "execute",
    strategy: "quality",
  }).find((item) => item.profile.provider === "glm" && item.profile.id === "glm-5.3");
  assert.ok(baseline);
  assert.ok((baseline.score - glm.score) <= 8.01, "learned routing adjustment must stay capped");
});
