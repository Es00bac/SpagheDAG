import crypto from "node:crypto";
import path from "node:path";
import {
  getKnowledgeEntry,
  listKnowledgeEntries,
  listModelObservations,
  saveKnowledgeEntry,
  saveModelObservation,
  updateModelObservationRecord,
} from "./store.js";
import type {
  KnowledgeAddendum,
  KnowledgeEntry,
  KnowledgeEvidence,
  KnowledgeKind,
  KnowledgeOutcome,
  KnowledgeOverview,
  KnowledgeScope,
  KnowledgeStatus,
  ModelCompetence,
  ModelObservation,
  ModelOutcomeCause,
  NodeEndStatus,
  ProviderId,
  RunOutcome,
  WorkContext,
} from "./types.js";
import type { RankedModel, TaskProfile } from "./capabilities.js";

const DAY = 24 * 60 * 60 * 1_000;
/** Ranking-weight half-life for competence evidence; the durable ledger never ages. */
export const COMPETENCE_HALF_LIFE_DAYS = 21;
/** A leader whose newest relevant observation is older than this is stale. */
export const STALE_LEADER_DAYS = 14;
const HALF_LIFE = COMPETENCE_HALF_LIFE_DAYS * DAY;

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.max(minimum, Math.min(maximum, value));

const rounded = (value: number, places = 3): number => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

export function projectKeyFor(cwd?: string): string {
  return path.resolve(cwd ?? ".");
}

const normalizeWords = (value: string): string[] => value
  .toLowerCase()
  .replace(/https?:\/\/\S+/g, " ")
  .replace(/[^a-z0-9._/-]+/g, " ")
  .split(/\s+/)
  .map((word) => word.replace(/^[-._/]+|[-._/]+$/g, ""))
  .filter((word) => word.length > 1);

const tokenSimilarity = (left: string | string[], right: string | string[]): number => {
  const a = new Set(Array.isArray(left) ? left : normalizeWords(left));
  const b = new Set(Array.isArray(right) ? right : normalizeWords(right));
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const token of a) if (b.has(token)) overlap += 1;
  return overlap / (a.size + b.size - overlap);
};

function evidenceStrings(value: unknown, output: string[], depth = 0): void {
  if (output.length >= 120 || depth > 6 || value === null || value === undefined) return;
  if (typeof value === "string") {
    output.push(value.slice(0, 8_000));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 80)) evidenceStrings(item, output, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 80)) {
      if (/path|file|directory|cwd|command|title|name|content/i.test(key)) evidenceStrings(item, output, depth + 1);
    }
  }
}

function areasFromText(text: string, projectKey: string): string[] {
  const normalizedProject = projectKeyFor(projectKey);
  const candidates = text.match(/(?:\.{0,2}\/|\/)?(?:[A-Za-z0-9_@+.-]+\/)+[A-Za-z0-9_@+.-]+/g) ?? [];
  const areas = new Set<string>();
  for (const raw of candidates.slice(0, 160)) {
    if (/^https?:/i.test(raw) || raw.includes("node_modules/") || raw.includes(".git/")) continue;
    const withoutPosition = raw.replace(/:\d+(?::\d+)?$/, "");
    let relative = withoutPosition;
    if (path.isAbsolute(withoutPosition)) {
      const resolved = path.resolve(withoutPosition);
      if (resolved === normalizedProject) continue;
      if (!resolved.startsWith(`${normalizedProject}${path.sep}`)) continue;
      relative = path.relative(normalizedProject, resolved);
    }
    relative = relative.replace(/^\.\//, "").replace(/^\.\.\//, "");
    const parts = relative.split(/[\\/]+/).filter(Boolean);
    if (parts.length === 0) continue;
    const first = parts[0]!.toLowerCase();
    if (["tmp", "home", "usr", "var", "mnt"].includes(first) && path.isAbsolute(withoutPosition)) continue;
    if (/^(test|tests|__tests__|spec|specs)$/.test(first)) areas.add("tests");
    else if (/^(doc|docs|documentation)$/.test(first)) areas.add("docs");
    else if (first === "src" && parts[1]) areas.add(`src/${parts[1]!.toLowerCase()}`);
    else areas.add(first);
  }
  return [...areas];
}

/** Build the stable context used by both the evidence ledger and generated
 * knowledge. Concrete tool/file paths win over prompt inference. */
export function workContextFor(options: {
  projectKey: string;
  /** Physical workspace root used only to classify file/path evidence. */
  projectRoot?: string;
  task: TaskProfile;
  text?: string;
  stage?: string;
  toolEvidence?: unknown[];
}): WorkContext {
  const projectRoot = options.projectRoot ?? options.projectKey;
  const toolStrings: string[] = [];
  for (const value of options.toolEvidence ?? []) evidenceStrings(value, toolStrings);
  const evidenceAreas = areasFromText(toolStrings.join("\n"), projectRoot);
  const text = options.text ?? "";
  const textAreas = areasFromText(text, projectRoot);
  let projectArea = "project-wide";
  let projectAreaSource: WorkContext["projectAreaSource"] = "fallback";
  const selectedAreas = evidenceAreas.length > 0 ? evidenceAreas : textAreas;
  if (selectedAreas.length === 1) {
    projectArea = selectedAreas[0]!;
    projectAreaSource = evidenceAreas.length > 0 ? "tool-evidence" : "task-text";
  } else if (selectedAreas.length > 1) {
    projectArea = "cross-area";
    projectAreaSource = evidenceAreas.length > 0 ? "tool-evidence" : "task-text";
  } else {
    const semanticAreas: Array<[string, RegExp]> = [
      ["frontend", /\b(frontend|ui|ux|react|vue|svelte|css|component|browser interface)\b/i],
      ["backend", /\b(backend|server|api|endpoint|websocket|service)\b/i],
      ["tests", /\b(test|tests|testing|coverage|fixture|assert)\b/i],
      ["docs", /\b(documentation|docs?|readme|guide)\b/i],
      ["data", /\b(database|sqlite|postgres|schema|query|sql|data model)\b/i],
      ["infrastructure", /\b(devops|deploy|docker|container|ci|cd|infrastructure|build pipeline)\b/i],
    ];
    const inferred = semanticAreas.filter(([, pattern]) => pattern.test(text)).map(([area]) => area);
    if (inferred.length === 1) {
      projectArea = inferred[0]!;
      projectAreaSource = "task-text";
    } else if (inferred.length > 1) {
      projectArea = "cross-area";
      projectAreaSource = "task-text";
    }
  }
  return {
    taskKind: options.task.kind,
    taskCategory: options.task.primaryCategory,
    taskCategories: options.task.categories,
    projectArea,
    projectAreaSource,
    ...(options.stage ? { stage: options.stage } : {}),
  };
}

function knowledgeContextSimilarity(left?: WorkContext, right?: WorkContext): number {
  if (!left || !right) return 0;
  let total = 0;
  let weight = 0;
  const compare = (matches: boolean, amount: number) => {
    weight += amount;
    if (matches) total += amount;
  };
  compare(left.taskKind === right.taskKind, 0.15);
  compare(left.taskCategory === right.taskCategory || left.taskCategories.some((item) => right.taskCategories.includes(item)), 0.35);
  compare(left.projectArea === right.projectArea, 0.3);
  if (left.stage || right.stage) compare(left.stage === right.stage, 0.2);
  return weight ? total / weight : 0;
}

/** Conservative lexical + structured-context similarity. It intentionally
 * requires title/body evidence so broad tags alone cannot collapse unrelated
 * memories. */
export function knowledgeSimilarity(
  left: Pick<KnowledgeEntry, "title" | "body" | "tags" | "context" | "consolidationKey">,
  right: Pick<KnowledgeEntry, "title" | "body" | "tags" | "context" | "consolidationKey">,
): number {
  if (left.consolidationKey && left.consolidationKey === right.consolidationKey) return 1;
  const title = tokenSimilarity(left.title, right.title);
  const body = tokenSimilarity(normalizeWords(left.body).slice(0, 400), normalizeWords(right.body).slice(0, 400));
  const tags = tokenSimilarity(left.tags, right.tags);
  const context = knowledgeContextSimilarity(left.context, right.context);
  return rounded(title * 0.44 + body * 0.24 + tags * 0.17 + context * 0.15);
}

function outcomeCounts(outcome: KnowledgeOutcome): Pick<KnowledgeEvidence, "successes" | "failures" | "neutral"> {
  return {
    successes: outcome === "success" ? 1 : 0,
    failures: outcome === "failure" ? 1 : 0,
    neutral: outcome === "neutral" ? 1 : 0,
  };
}

function smoothedKnowledgeSuccess(successes: number, failures: number): number | undefined {
  if (successes + failures === 0) return undefined;
  return rounded((successes + 1) / (successes + failures + 2));
}

export function createKnowledgeEntry(input: {
  scope?: KnowledgeScope;
  projectKey?: string;
  kind?: KnowledgeKind;
  title: string;
  body: string;
  tags?: string[];
  links?: string[];
  confidence?: number;
  status?: KnowledgeStatus;
  consolidationKey?: string;
  context?: WorkContext;
  evidence?: KnowledgeEvidence;
  sourceRunId?: string;
  sourceNodeId?: string;
}): KnowledgeEntry {
  const now = Date.now();
  const scope = input.scope ?? (input.projectKey ? "project" : "global");
  const entry: KnowledgeEntry = {
    id: crypto.randomUUID(),
    scope,
    ...(scope === "project" && input.projectKey ? { projectKey: projectKeyFor(input.projectKey) } : {}),
    kind: input.kind ?? "project-note",
    title: input.title.trim().slice(0, 240) || "Untitled memory",
    body: input.body.trim().slice(0, 200_000),
    tags: [...new Set((input.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean))].slice(0, 40),
    links: [...new Set((input.links ?? []).filter(Boolean))].slice(0, 100),
    confidence: rounded(clamp(input.confidence ?? 0.7, 0, 1)),
    status: input.status ?? "active",
    ...(input.consolidationKey ? { consolidationKey: input.consolidationKey.slice(0, 500) } : {}),
    ...(input.context ? { context: input.context } : {}),
    ...(input.evidence ? { evidence: input.evidence } : {}),
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    ...(input.sourceNodeId ? { sourceNodeId: input.sourceNodeId } : {}),
    createdAt: now,
    updatedAt: now,
  };
  saveKnowledgeEntry(entry);
  return entry;
}

export interface KnowledgeConsolidationResult {
  entry: KnowledgeEntry;
  action: "created" | "updated";
  similarity: number;
  addendumAdded: boolean;
}

/** Store generated knowledge as accumulating evidence. Manual notes continue
 * to use createKnowledgeEntry so the operator always retains explicit control
 * over document boundaries. */
export function consolidateKnowledgeEntry(input: {
  scope?: KnowledgeScope;
  projectKey?: string;
  kind?: KnowledgeKind;
  title: string;
  body: string;
  tags?: string[];
  links?: string[];
  confidence?: number;
  status?: KnowledgeStatus;
  consolidationKey?: string;
  context?: WorkContext;
  outcome?: KnowledgeOutcome;
  sourceRunId?: string;
  sourceNodeId?: string;
}): KnowledgeConsolidationResult {
  const scope = input.scope ?? (input.projectKey ? "project" : "global");
  const normalizedProject = scope === "project" && input.projectKey ? projectKeyFor(input.projectKey) : undefined;
  const kind = input.kind ?? "project-note";
  const draft = {
    title: input.title.trim().slice(0, 240) || "Untitled memory",
    body: input.body.trim().slice(0, 200_000),
    tags: [...new Set((input.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean))].slice(0, 40),
    context: input.context,
    consolidationKey: input.consolidationKey,
  };
  const candidates = listKnowledgeEntries({
    ...(normalizedProject ? { projectKey: normalizedProject } : {}),
    kind,
    limit: 500,
  }).filter((entry) => entry.scope === scope && entry.status !== "archived" && entry.status !== "superseded");
  const ranked = candidates
    .map((entry) => ({ entry, similarity: knowledgeSimilarity(entry, draft) }))
    .sort((a, b) => b.similarity - a.similarity);
  const best = ranked[0];
  const titleSimilarity = best ? tokenSimilarity(best.entry.title, draft.title) : 0;
  const exactTitle = best
    ? normalizeWords(best.entry.title).join(" ") === normalizeWords(draft.title).join(" ")
    : false;
  const structuredMatch = Boolean(input.consolidationKey && best?.entry.consolidationKey === input.consolidationKey);
  const threshold = kind === "reflection" ? 0.8 : 0.74;
  const shouldMerge = Boolean(best && (
    structuredMatch
    || (best.similarity >= threshold && titleSimilarity >= 0.34)
    || (exactTitle && knowledgeContextSimilarity(best.entry.context, input.context) >= 0.5)
  ));
  const now = Date.now();
  const outcome = input.outcome ?? "neutral";
  const confidence = rounded(clamp(input.confidence ?? 0.7, 0, 1));

  if (!shouldMerge || !best) {
    const counts = outcomeCounts(outcome);
    const evidence: KnowledgeEvidence = {
      occurrences: 1,
      ...counts,
      ...(smoothedKnowledgeSuccess(counts.successes, counts.failures) === undefined
        ? {}
        : { successRate: smoothedKnowledgeSuccess(counts.successes, counts.failures) }),
      lastOutcome: outcome,
      lastObservedAt: now,
      addenda: [],
    };
    const entry = createKnowledgeEntry({
      ...input,
      scope,
      projectKey: normalizedProject,
      kind,
      title: draft.title,
      body: draft.body,
      tags: draft.tags,
      confidence,
      evidence,
    });
    return { entry, action: "created", similarity: best?.similarity ?? 0, addendumAdded: false };
  }

  const current = best.entry;
  const existingEvidence: KnowledgeEvidence = current.evidence ?? {
    occurrences: 1,
    successes: 0,
    failures: 0,
    neutral: 1,
    lastOutcome: "neutral",
    lastObservedAt: current.updatedAt,
    addenda: [],
  };
  const counts = outcomeCounts(outcome);
  const successes = existingEvidence.successes + counts.successes;
  const failures = existingEvidence.failures + counts.failures;
  const neutral = existingEvidence.neutral + counts.neutral;
  const normalizedBody = normalizeWords(draft.body).join(" ");
  const duplicateBody = normalizedBody === normalizeWords(current.body).join(" ")
    || existingEvidence.addenda.some((item) => normalizeWords(item.body).join(" ") === normalizedBody);
  const addendum: KnowledgeAddendum | undefined = !draft.body || duplicateBody ? undefined : {
    id: crypto.randomUUID(),
    body: draft.body,
    outcome,
    confidence,
    ...(input.context ? { context: input.context } : {}),
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    ...(input.sourceNodeId ? { sourceNodeId: input.sourceNodeId } : {}),
    createdAt: now,
  };
  const occurrences = existingEvidence.occurrences + 1;
  const evidence: KnowledgeEvidence = {
    occurrences,
    successes,
    failures,
    neutral,
    ...(smoothedKnowledgeSuccess(successes, failures) === undefined
      ? {}
      : { successRate: smoothedKnowledgeSuccess(successes, failures) }),
    lastOutcome: outcome,
    lastObservedAt: now,
    addenda: [...existingEvidence.addenda, ...(addendum ? [addendum] : [])].slice(-100),
  };
  const next: KnowledgeEntry = {
    ...current,
    tags: [...new Set([...current.tags, ...draft.tags])].slice(0, 40),
    links: [...new Set([...current.links, ...(input.links ?? [])])].slice(0, 100),
    confidence: rounded(clamp((current.confidence * existingEvidence.occurrences + confidence) / occurrences, 0, 1)),
    ...(current.consolidationKey || !input.consolidationKey ? {} : { consolidationKey: input.consolidationKey }),
    ...(current.context || !input.context ? {} : { context: input.context }),
    evidence,
    updatedAt: now,
  };
  saveKnowledgeEntry(next);
  return { entry: next, action: "updated", similarity: best.similarity, addendumAdded: Boolean(addendum) };
}

export function updateKnowledgeEntry(
  id: string,
  patch: Partial<Pick<KnowledgeEntry, "scope" | "projectKey" | "kind" | "title" | "body" | "tags" | "links" | "confidence" | "status">>,
): KnowledgeEntry | undefined {
  const current = getKnowledgeEntry(id);
  if (!current) return undefined;
  const scope = patch.scope ?? current.scope;
  const next: KnowledgeEntry = {
    ...current,
    ...patch,
    scope,
    ...(scope === "project"
      ? { projectKey: projectKeyFor(patch.projectKey ?? current.projectKey) }
      : { projectKey: undefined }),
    title: (patch.title ?? current.title).trim().slice(0, 240) || "Untitled memory",
    body: (patch.body ?? current.body).trim().slice(0, 200_000),
    tags: [...new Set((patch.tags ?? current.tags).map((tag) => tag.trim().toLowerCase()).filter(Boolean))].slice(0, 40),
    links: [...new Set((patch.links ?? current.links).filter(Boolean))].slice(0, 100),
    confidence: rounded(clamp(patch.confidence ?? current.confidence, 0, 1)),
    updatedAt: Date.now(),
  };
  saveKnowledgeEntry(next);
  return next;
}

/**
 * Stamp the owning run's terminal delivery outcome onto every observation it
 * produced. Advisory and needs-operator runs must never teach the router that
 * the model successfully delivered work; the durable ledger keeps the rows.
 */
export function finalizeRunObservations(
  runId: string,
  outcome: RunOutcome,
  annotation?: { reason: string },
): number {
  const observations = listModelObservations({ runId });
  const at = Date.now();
  for (const observation of observations) {
    const annotated: ModelObservation = {
      ...observation,
      runOutcome: outcome,
      ...(annotation
        ? { annotations: [...(observation.annotations ?? []), { outcome, reason: annotation.reason, at }] }
        : {}),
    };
    updateModelObservationRecord(annotated);
  }
  return observations.length;
}

export function recordModelObservation(input: {
  runId: string;
  nodeId: string;
  agentProfileId?: string;
  agentProfileRevisionId?: string;
  agentProfileBindingDigest?: string;
  projectKey: string;
  provider: ProviderId;
  model: string;
  taskKind: string;
  taskCategory?: string;
  taskCategories?: string[];
  projectArea?: string;
  projectAreaSource?: WorkContext["projectAreaSource"];
  stage: string;
  effort?: string;
  effortReason?: string;
  selectionReason?: string;
  selectionScore?: number;
  alternatives?: Array<{ provider: ProviderId; model: string; effort?: string; score: number }>;
  evidenceKind?: "execution" | "comparison" | "operator";
  outcomeCause?: ModelOutcomeCause;
  status: NodeEndStatus;
  /** MCP servers the lane actually carried, from the frozen task catalog. */
  mcpServerIds?: string[];
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  quality?: number;
  comparisonId?: string;
  note?: string;
}): ModelObservation {
  const observation: ModelObservation = {
    id: crypto.randomUUID(),
    ...input,
    projectKey: projectKeyFor(input.projectKey),
    taskCategory: input.taskCategory ?? input.taskKind,
    taskCategories: [...new Set(input.taskCategories ?? [input.taskCategory ?? input.taskKind])],
    projectArea: input.projectArea ?? "project-wide",
    projectAreaSource: input.projectAreaSource ?? "fallback",
    evidenceKind: input.evidenceKind ?? (input.comparisonId ? "comparison" : "execution"),
    outcomeCause: input.outcomeCause ?? (input.status === "ok"
      ? "model-answered"
      : input.status === "limit"
        ? "capacity"
        : "unknown"),
    ...(input.mcpServerIds && input.mcpServerIds.length > 0
      ? { mcpServerIds: [...new Set(input.mcpServerIds)].slice(0, 16) }
      : {}),
    durationMs: Math.max(0, Math.round(input.durationMs)),
    inputTokens: Math.max(0, Math.round(input.inputTokens)),
    outputTokens: Math.max(0, Math.round(input.outputTokens)),
    ...(input.quality === undefined ? {} : { quality: rounded(clamp(input.quality, 0, 1)) }),
    createdAt: Date.now(),
  };
  saveModelObservation(observation);
  return observation;
}

export function modelCompetence(options: {
  projectKey?: string;
  taskKind?: string;
  taskCategory?: string;
  taskCategories?: string[];
  projectArea?: string;
  effort?: string;
  stage?: string;
  mcpServerId?: string;
  /** Ranking-weight reference time; defaults to now. Keeps decay deterministic for tests. */
  at?: number;
  limit?: number;
} = {}): ModelCompetence[] {
  const projectKey = options.projectKey ? projectKeyFor(options.projectKey) : undefined;
  const observations = listModelObservations({
    taskKind: options.taskKind,
    stage: options.stage,
    includeOtherProjects: true,
    limit: options.limit ?? 10_000,
  });
  const now = options.at ?? Date.now();
  const targeted = Boolean(options.taskCategory || options.projectArea || options.effort);
  const targetCategories = new Set([options.taskCategory, ...(options.taskCategories ?? [])].filter((item): item is string => Boolean(item)));
  const categoryWeightFor = (observation: ModelObservation): number => {
    if (targetCategories.size === 0) return 1;
    const observed = new Set(observation.taskCategories ?? [observation.taskCategory ?? observation.taskKind]);
    if (options.taskCategory && (observation.taskCategory ?? observation.taskKind) === options.taskCategory) return 1;
    if ([...targetCategories].some((item) => observed.has(item))) return 0.72;
    return observation.taskKind === options.taskKind ? 0.24 : 0.08;
  };
  const areaWeightFor = (observation: ModelObservation): number => {
    if (!options.projectArea) return 1;
    const observed = observation.projectArea ?? "project-wide";
    if (observed === options.projectArea) return 1;
    if (observed === "project-wide" || options.projectArea === "project-wide") return 0.48;
    if (observed === "cross-area" || options.projectArea === "cross-area") return 0.55;
    if (observed.split("/")[0] === options.projectArea.split("/")[0]) return 0.72;
    return 0.14;
  };
  const effortWeightFor = (observation: ModelObservation): number => {
    if (!options.effort) return 1;
    if (observation.effort === options.effort) return 1;
    if (!observation.effort) return 0.45;
    const order = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
    const distance = Math.abs(order.indexOf(observation.effort) - order.indexOf(options.effort));
    return distance === 1 ? 0.5 : 0.2;
  };
  interface Accumulator {
    provider: ProviderId;
    model: string;
    taskKind: string;
    taskCategory: string;
    projectArea: string;
    stage: string;
    effort: string;
    samples: number;
    exactSamples: number;
    rawSuccesses: number;
    rawFailures: number;
    projectSamples: number;
    crossProjectSamples: number;
    effective: number;
    weightedSuccesses: number;
    judged: number;
    qualityWeight: number;
    quality: number;
    comparisons: Set<string>;
    duration: number;
    tokens: number;
    lastSeenAt: number;
  }
  const grouped = new Map<string, Accumulator>();
  for (const observation of observations) {
    const projectWeight = !projectKey
      ? 1
      : observation.projectKey === projectKey
        ? 1
        : 0.18;
    const categoryWeight = categoryWeightFor(observation);
    const areaWeight = areaWeightFor(observation);
    const effortWeight = effortWeightFor(observation);
    const ageWeight = 0.5 ** (Math.max(0, now - observation.createdAt) / HALF_LIFE);
    const relevance = categoryWeight * areaWeight * effortWeight;
    const weight = projectWeight * relevance * ageWeight;
    const taskCategory = targeted && options.taskCategory
      ? options.taskCategory
      : observation.taskCategory ?? observation.taskKind;
    const projectArea = targeted && options.projectArea
      ? options.projectArea
      : observation.projectArea ?? "project-wide";
    const effort = targeted && options.effort
      ? options.effort
      : observation.effort ?? "default";
    const key = `${observation.provider}\u0000${observation.model}\u0000${observation.taskKind}\u0000${taskCategory}\u0000${projectArea}\u0000${observation.stage}\u0000${effort}`;
    const current = grouped.get(key) ?? {
      provider: observation.provider,
      model: observation.model,
      taskKind: observation.taskKind,
      taskCategory,
      projectArea,
      stage: observation.stage,
      effort,
      samples: 0,
      exactSamples: 0,
      rawSuccesses: 0,
      rawFailures: 0,
      projectSamples: 0,
      crossProjectSamples: 0,
      effective: 0,
      weightedSuccesses: 0,
      judged: 0,
      qualityWeight: 0,
      quality: 0,
      comparisons: new Set<string>(),
      duration: 0,
      tokens: 0,
      lastSeenAt: 0,
    };
    // Comparison scores are quality evidence, not another execution. Keeping
    // their zero duration/token values out of the mechanical aggregates avoids
    // making compared models look artificially faster or more reliable.
    const judgmentOnly = observation.quality !== undefined
      && Boolean(observation.comparisonId)
      && observation.durationMs === 0
      && observation.inputTokens + observation.outputTokens === 0;
    // Only a completed model answer is safe competence evidence. Provider
    // demand, transport, harness/configuration, tool, timeout, and operator
    // failures remain in the durable ledger without teaching the router that
    // the model could not perform this kind of work. Legacy observations with
    // no cause remain conservatively unknown unless they succeeded. Runs that
    // only delivered advice count as neutral regardless of node status: an
    // advisory run outcome is an outcome-axis fact, not model incompetence.
    const advisoryRunOutcome = observation.runOutcome === "advisory" || observation.runOutcome === "needs_operator";
    const outcomeCause: ModelOutcomeCause = advisoryRunOutcome
      ? "advisory-run-outcome"
      : observation.outcomeCause ?? (observation.status === "ok" ? "model-answered" : "unknown");
    const competenceEligible = outcomeCause === "model-answered";
    // Tool-scoped queries stay honest: observations that did not carry the
    // requested server inform presence only, never ranking weights. With no
    // carrying observation at all the row surfaces the uninformed prior.
    const carriesTool = !options.mcpServerId
      || (observation.mcpServerIds ?? []).includes(options.mcpServerId);
    const mechanicalWeight = judgmentOnly || !competenceEligible || !carriesTool ? 0 : weight;
    const exact = (!projectKey || observation.projectKey === projectKey)
      && (!options.taskCategory || (observation.taskCategory ?? observation.taskKind) === options.taskCategory)
      && (!options.projectArea || (observation.projectArea ?? "project-wide") === options.projectArea)
      && (!options.effort || observation.effort === options.effort)
      && (!options.mcpServerId || carriesTool);
    const relevantMechanical = !judgmentOnly && competenceEligible && relevance >= 0.12 && carriesTool;
    current.samples += relevantMechanical ? 1 : 0;
    current.exactSamples += relevantMechanical && exact ? 1 : 0;
    current.projectSamples += relevantMechanical && (!projectKey || observation.projectKey === projectKey) ? 1 : 0;
    current.crossProjectSamples += relevantMechanical && Boolean(projectKey && observation.projectKey !== projectKey) ? 1 : 0;
    current.rawSuccesses += relevantMechanical && observation.status === "ok" ? 1 : 0;
    current.rawFailures += relevantMechanical && observation.status !== "ok" ? 1 : 0;
    current.effective += mechanicalWeight;
    current.weightedSuccesses += (observation.status === "ok" ? 1 : 0) * mechanicalWeight;
    current.duration += observation.durationMs * mechanicalWeight;
    current.tokens += (observation.inputTokens + observation.outputTokens) * mechanicalWeight;
    current.lastSeenAt = Math.max(current.lastSeenAt, observation.createdAt);
    if (observation.quality !== undefined && carriesTool) {
      current.judged += 1;
      current.qualityWeight += weight;
      current.quality += observation.quality * weight;
    }
    if (observation.comparisonId) current.comparisons.add(observation.comparisonId);
    grouped.set(key, current);
  }
  return [...grouped.values()].map((item) => {
    // A Jeffreys prior and a visible interval keep tiny samples from becoming
    // folklore while remaining neutral about an unobserved model.
    const successRate = (item.weightedSuccesses + 0.5) / (item.effective + 1);
    const posteriorN = item.effective + 1;
    const successRadius = 1.96 * Math.sqrt(Math.max(0, successRate * (1 - successRate)) / Math.max(1, posteriorN));
    const quality = (item.quality + 1.3) / (item.qualityWeight + 2);
    const observationConfidence = 1 - Math.exp(-item.effective / 5);
    const judgeConfidence = 1 - Math.exp(-item.qualityWeight / 3);
    const successAdjustment = clamp((successRate - 0.72) * 8, -2.2, 2.2) * observationConfidence;
    const qualityAdjustment = clamp((quality - 0.65) * 18, -6, 6) * judgeConfidence;
    return {
      provider: item.provider,
      model: item.model,
      taskKind: item.taskKind,
      taskCategory: item.taskCategory,
      projectArea: item.projectArea,
      stage: item.stage,
      effort: item.effort,
      samples: item.samples,
      exactSamples: item.exactSamples,
      successes: item.rawSuccesses,
      failures: item.rawFailures,
      projectSamples: item.projectSamples,
      crossProjectSamples: item.crossProjectSamples,
      effectiveSamples: rounded(item.effective),
      judgedSamples: item.judged,
      comparisons: item.comparisons.size,
      successRate: rounded(successRate),
      successLow: rounded(clamp(successRate - successRadius, 0, 1)),
      successHigh: rounded(clamp(successRate + successRadius, 0, 1)),
      quality: rounded(quality),
      confidence: rounded(clamp(observationConfidence * 0.35 + judgeConfidence * 0.65, 0, 1)),
      adjustment: rounded(clamp(successAdjustment + qualityAdjustment, -8, 8), 2),
      averageDurationMs: Math.round(item.duration / Math.max(0.001, item.effective)),
      averageTokens: Math.round(item.tokens / Math.max(0.001, item.effective)),
      ...(item.lastSeenAt ? { lastSeenAt: item.lastSeenAt } : {}),
    };
  }).sort((a, b) => b.adjustment - a.adjustment || b.confidence - a.confidence || b.samples - a.samples);
}

export interface ComparisonRecommendation {
  recommended: boolean;
  value: number;
  reason: string;
  uncertainModels: string[];
}

export function shouldRunComparison(
  mode: "auto" | "always" | "never",
  graphRecommendation: boolean | undefined,
  recommendation: ComparisonRecommendation,
): boolean {
  if (mode === "never") return false;
  if (mode === "always") return true;
  // Graph data may make the policy stricter, but cannot bypass the estimator's
  // cost, stakes, or cooldown decision. This keeps a broad recall heuristic
  // from accidentally benchmarking every cheap task.
  return graphRecommendation !== false && recommendation.recommended;
}

export function comparisonRecommendation(options: {
  projectKey: string;
  task: TaskProfile;
  projectArea?: string;
  candidates: RankedModel[];
  stage?: "plan" | "execute" | "verify";
  minValue?: number;
  cooldownHours?: number;
}): ComparisonRecommendation {
  const candidates = options.candidates.slice(0, 4);
  if (candidates.length < 2) return { recommended: false, value: 0, reason: "fewer than two viable model families", uncertainModels: [] };
  if (options.task.kind === "simple" || options.task.complexity <= 1) {
    return { recommended: false, value: 0.08, reason: "the task is cheaper to execute once than to benchmark", uncertainModels: [] };
  }
  const competence = modelCompetence({
    projectKey: options.projectKey,
    taskKind: options.task.kind,
    taskCategory: options.task.primaryCategory,
    taskCategories: options.task.categories,
    projectArea: options.projectArea ?? "project-wide",
    stage: options.stage ?? "execute",
  });
  const evidence = new Map<string, ModelCompetence>();
  for (const item of competence) {
    const key = `${item.provider}/${item.model}`;
    const current = evidence.get(key);
    if (!current || item.confidence > current.confidence) evidence.set(key, item);
  }
  const uncertainModels = candidates
    .filter((candidate) => (evidence.get(`${candidate.profile.provider}/${candidate.profile.id}`)?.confidence ?? 0) < 0.55)
    .map((candidate) => `${candidate.profile.provider}/${candidate.profile.id}`);
  const uncertainty = candidates.slice(0, 2).reduce((sum, candidate) => {
    return sum + 1 - (evidence.get(`${candidate.profile.provider}/${candidate.profile.id}`)?.confidence ?? 0);
  }, 0) / 2;
  const margin = Math.abs(candidates[0]!.score - candidates[1]!.score);
  const ambiguity = 1 - Math.min(1, margin / 18);
  const stakes = clamp(
    options.task.complexity / 5 + (options.task.highRisk ? 0.18 : 0) + (options.task.longHorizon ? 0.12 : 0),
    0,
    1,
  );
  const cooldown = Math.max(1, options.cooldownHours ?? 24) * 60 * 60 * 1_000;
  const latest = listKnowledgeEntries({
    projectKey: projectKeyFor(options.projectKey),
    kind: "comparison",
    limit: 40,
  }).find((entry) => entry.tags.includes(options.task.kind)
    && entry.tags.includes(options.task.primaryCategory)
    && entry.tags.includes(options.stage ?? "execute")
    && (!options.projectArea || entry.context?.projectArea === options.projectArea));
  const now = Date.now();
  const cooldownActive = Boolean(latest && now - latest.updatedAt < cooldown);
  const recentPenalty = cooldownActive ? 0.42 : 0;
  // A leader is re-challenged when its evidence has aged past the stale
  // threshold and a challenger's competence has closed to within 0.12. The
  // comparison cooldown still bounds how often this can fire.
  const leaderRow = evidence.get(`${candidates[0]!.profile.provider}/${candidates[0]!.profile.id}`);
  const leaderAgeDays = leaderRow?.lastSeenAt !== undefined
    ? Math.floor((now - leaderRow.lastSeenAt) / DAY)
    : undefined;
  const staleLeader = leaderAgeDays !== undefined
    && leaderAgeDays > STALE_LEADER_DAYS
    && candidates.slice(1).some((candidate) => {
      const row = evidence.get(`${candidate.profile.provider}/${candidate.profile.id}`);
      return row !== undefined && Math.abs(row.confidence - leaderRow!.confidence) <= 0.12;
    });
  const value = rounded(clamp(uncertainty * 0.38 + ambiguity * 0.27 + stakes * 0.35 - recentPenalty, 0, 1));
  const threshold = clamp(options.minValue ?? 0.62, 0.2, 0.95);
  const reasons = [
    `${uncertainModels.length} under-observed candidate${uncertainModels.length === 1 ? "" : "s"}`,
    `top-model margin ${rounded(margin, 1)}`,
    `task stakes ${rounded(stakes)}`,
    recentPenalty ? "a comparable experiment ran recently" : "no recent equivalent experiment",
    ...(staleLeader
      ? [`leader evidence is ${leaderAgeDays} days old; a close challenger deserves a fresh comparison`]
      : []),
  ];
  return {
    recommended: staleLeader ? !cooldownActive : value >= threshold,
    value,
    reason: reasons.join("; "),
    uncertainModels,
  };
}

interface ComparisonScore {
  provider: ProviderId;
  model: string;
  score: number;
  reason?: string;
}

const COMPARISON_PROVIDERS = new Set<ProviderId>(["claude", "codex", "kimi", "kimi-api", "glm"]);
const MAX_COMPARISON_SCORES = 32;

export function parseComparisonScores(text: string): { winner?: string; scores: ComparisonScore[] } {
  const marked = text.match(/<comparison>\s*([\s\S]*?)\s*<\/comparison>/i)?.[1];
  if (!marked) return { scores: [] };
  try {
    const parsed = JSON.parse(marked) as { winner?: unknown; scores?: unknown };
    const scores: ComparisonScore[] = [];
    const identities = new Set<string>();
    if (Array.isArray(parsed.scores)) {
      for (const value of parsed.scores.slice(0, MAX_COMPARISON_SCORES)) {
        if (typeof value !== "object" || value === null) continue;
        const row = value as Record<string, unknown>;
        if (
          typeof row.provider !== "string"
          || !COMPARISON_PROVIDERS.has(row.provider as ProviderId)
          || typeof row.model !== "string"
          || row.model.length === 0
          || row.model.length > 200
          || typeof row.score !== "number"
          || !Number.isFinite(row.score)
        ) continue;
        const identity = `${row.provider}\u0000${row.model}`;
        if (identities.has(identity)) continue;
        identities.add(identity);
        const score = row.score > 1 ? row.score / 100 : row.score;
        scores.push({
          provider: row.provider as ProviderId,
          model: row.model,
          score: clamp(score, 0, 1),
          ...(typeof row.reason === "string" ? { reason: row.reason.slice(0, 1_000) } : {}),
        });
      }
    }
    const winner = typeof parsed.winner === "string" && parsed.winner.length > 0 && parsed.winner.length <= 300
      ? parsed.winner
      : undefined;
    return { ...(winner ? { winner } : {}), scores };
  } catch {
    return { scores: [] };
  }
}

export function recordComparison(input: {
  runId: string;
  nodeId: string;
  projectKey: string;
  task: TaskProfile;
  context: WorkContext;
  stage?: "plan" | "execute" | "verify";
  judgeOutput: string;
  candidates: Array<{ selected: RankedModel; output: string }>;
}): KnowledgeConsolidationResult {
  const comparisonId = crypto.randomUUID();
  const parsed = parseComparisonScores(input.judgeOutput);
  const candidates = new Map(input.candidates.map((candidate) => [
    `${candidate.selected.profile.provider}\u0000${candidate.selected.profile.id}`,
    candidate,
  ]));
  const validScores = parsed.scores.flatMap((score) => {
    const candidate = candidates.get(`${score.provider}\u0000${score.model}`);
    return candidate ? [{ score, candidate }] : [];
  });
  for (const { score, candidate } of validScores) {
    recordModelObservation({
      runId: input.runId,
      nodeId: input.nodeId,
      projectKey: input.projectKey,
      provider: score.provider,
      model: score.model,
      taskKind: input.task.kind,
      taskCategory: input.context.taskCategory,
      taskCategories: input.context.taskCategories,
      projectArea: input.context.projectArea,
      projectAreaSource: input.context.projectAreaSource,
      // Candidates remain read-only for safety; the selected stage records
      // which skill context the experiment was designed to measure.
      stage: input.stage ?? "execute",
      ...(candidate.selected.effort ? { effort: candidate.selected.effort } : {}),
      selectionReason: candidate.selected.reasons.join("; "),
      selectionScore: candidate.selected.score,
      evidenceKind: "comparison",
      outcomeCause: "model-answered",
      status: "ok",
      durationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      quality: score.score,
      comparisonId,
      note: score.reason ?? "independent comparison score",
    });
  }
  const candidateList = input.candidates.map((candidate) => `${candidate.selected.profile.provider}/${candidate.selected.profile.id}`).join(", ");
  const reportedWinner = parsed.winner && input.candidates.some(
    (candidate) => `${candidate.selected.profile.provider}/${candidate.selected.profile.id}` === parsed.winner,
  ) ? parsed.winner : undefined;
  const stage = input.stage ?? "execute";
  return consolidateKnowledgeEntry({
    scope: "project",
    projectKey: input.projectKey,
    kind: "comparison",
    title: `Model comparison · ${input.context.taskCategory} · ${input.context.projectArea} · ${stage}`,
    body: [
      `Candidates: ${candidateList}`,
      reportedWinner ? `Winner: ${reportedWinner}` : "Winner: not structurally reported",
      "",
      input.judgeOutput,
    ].join("\n"),
    tags: [input.task.kind, input.context.taskCategory, input.context.projectArea, stage, "model-evidence", ...input.candidates.map((candidate) => candidate.selected.profile.provider)],
    confidence: validScores.length >= 2 ? 0.82 : 0.45,
    consolidationKey: `comparison:${input.task.kind}:${input.context.taskCategory}:${input.context.projectArea}:${stage}`,
    context: { ...input.context, stage },
    outcome: validScores.length >= 2 ? "success" : "failure",
    sourceRunId: input.runId,
    sourceNodeId: input.nodeId,
  });
}

export function recallForTask(options: {
  projectKey: string;
  task: TaskProfile;
  projectArea?: string;
  scope?: "project" | "global" | "both";
  query?: string;
}): {
  preferredModel: string;
  confidence: number;
  comparisonRecommended: boolean;
  evidence: KnowledgeEntry[];
  competence: ModelCompetence[];
} {
  const scope = options.scope ?? "both";
  const targetContext: WorkContext = {
    taskKind: options.task.kind,
    taskCategory: options.task.primaryCategory,
    taskCategories: options.task.categories,
    projectArea: options.projectArea ?? "project-wide",
    projectAreaSource: options.projectArea ? "task-text" : "fallback",
  };
  const entries = listKnowledgeEntries({
    ...(scope === "global" ? {} : { projectKey: projectKeyFor(options.projectKey) }),
    includeGlobal: scope === "both",
    query: options.query,
    limit: 30,
  }).filter((entry) => entry.status !== "archived" && (scope !== "global" || entry.scope === "global"))
    .sort((a, b) => knowledgeContextSimilarity(b.context, targetContext) - knowledgeContextSimilarity(a.context, targetContext) || b.updatedAt - a.updatedAt);
  const competence = modelCompetence({
    projectKey: options.projectKey,
    taskKind: options.task.kind,
    taskCategory: options.task.primaryCategory,
    taskCategories: options.task.categories,
    projectArea: options.projectArea ?? "project-wide",
  })
    .filter((item) => item.stage === "execute" || item.stage === "propose")
    .slice(0, 20);
  const preferred = competence[0];
  return {
    preferredModel: preferred ? `${preferred.provider}/${preferred.model}` : "",
    confidence: preferred?.confidence ?? 0,
    comparisonRecommended: !preferred || preferred.confidence < 0.55 || options.task.parallelBeneficial,
    evidence: entries,
    competence,
  };
}

export function reflectionDue(projectKey: string, everyObservations = 8): { due: boolean; count: number; since?: number } {
  const reflections = listKnowledgeEntries({ projectKey: projectKeyFor(projectKey), kind: "reflection", limit: 1 });
  const since = reflections[0]?.updatedAt;
  const observations = listModelObservations({
    projectKey: projectKeyFor(projectKey),
    ...(since ? { since } : {}),
    limit: Math.max(1, everyObservations * 4),
  });
  return { due: observations.length >= Math.max(2, everyObservations), count: observations.length, ...(since ? { since } : {}) };
}

export function parseReflectionEntries(text: string): Array<{ title: string; body: string; kind: KnowledgeKind; tags: string[]; confidence: number }> {
  const marked = text.match(/<memories>\s*([\s\S]*?)\s*<\/memories>/i)?.[1];
  if (!marked) return [];
  try {
    const parsed = JSON.parse(marked) as { entries?: unknown };
    if (!Array.isArray(parsed.entries)) return [];
    return parsed.entries.slice(0, 12).flatMap((value) => {
      if (typeof value !== "object" || value === null) return [];
      const row = value as Record<string, unknown>;
      if (typeof row.title !== "string" || typeof row.body !== "string") return [];
      const allowed = new Set<KnowledgeKind>(["project-note", "model-insight", "decision", "lesson", "reflection"]);
      const kind = allowed.has(row.kind as KnowledgeKind) ? row.kind as KnowledgeKind : "reflection";
      return [{
        title: row.title,
        body: row.body,
        kind,
        tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === "string") : [],
        confidence: clamp(Number(row.confidence) || 0.6, 0, 1),
      }];
    });
  } catch {
    return [];
  }
}

export function knowledgeOverview(projectKey?: string, query?: string): KnowledgeOverview {
  const normalized = projectKey ? projectKeyFor(projectKey) : undefined;
  const entries = listKnowledgeEntries({
    ...(normalized ? { projectKey: normalized, includeGlobal: true } : {}),
    query,
    limit: 600,
  });
  const observations = listModelObservations({ includeOtherProjects: true, limit: 20_000 });
  const recentObservations = listModelObservations({
    ...(normalized ? { projectKey: normalized } : {}),
    includeOtherProjects: !normalized,
    limit: 120,
  });
  const projects = new Map<string, { key: string; entries: number; observations: number; updatedAt: number }>();
  for (const entry of listKnowledgeEntries({ limit: 2_000 })) {
    if (!entry.projectKey) continue;
    const current = projects.get(entry.projectKey) ?? { key: entry.projectKey, entries: 0, observations: 0, updatedAt: 0 };
    current.entries += 1;
    current.updatedAt = Math.max(current.updatedAt, entry.updatedAt);
    projects.set(entry.projectKey, current);
  }
  for (const observation of observations) {
    const current = projects.get(observation.projectKey) ?? { key: observation.projectKey, entries: 0, observations: 0, updatedAt: 0 };
    current.observations += 1;
    current.updatedAt = Math.max(current.updatedAt, observation.createdAt);
    projects.set(observation.projectKey, current);
  }
  const competencies = modelCompetence({ projectKey: normalized });
  return {
    ...(normalized ? { projectKey: normalized } : {}),
    entries,
    competencies,
    recentObservations,
    projects: [...projects.values()].sort((a, b) => b.updatedAt - a.updatedAt),
    totals: {
      entries: listKnowledgeEntries({ limit: 2_000 }).length,
      observations: observations.length,
      comparisons: listKnowledgeEntries({ kind: "comparison", limit: 2_000 })
        .reduce((total, entry) => total + (entry.evidence?.occurrences ?? 1), 0),
      models: new Set(observations.map((item) => `${item.provider}/${item.model}`)).size,
    },
  };
}
