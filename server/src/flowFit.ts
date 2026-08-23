import { classifyTask, type TaskProfile } from "./capabilities.js";
import { COMPETENCE_HALF_LIFE_DAYS, projectKeyFor } from "./learning.js";
import { listGraphs, listRuns } from "./store.js";
import { TEMPLATES } from "./templates.js";
import type { Graph, RunOutcome } from "./types.js";

const DAY = 24 * 60 * 60 * 1_000;
export const FLOW_FIT_SCORE_FLOOR = 0.4;

export interface RankedFlowFit {
  graphId: string;
  name: string;
  scope: "project" | "global" | "builtin";
  projectId?: string;
  score: number;
  confidence: number;
  interval: { low: number; high: number };
  samples: number;
  delivered: number;
  advisory: number;
  needsOperator: number;
  evidence: string;
  metadataMatch: boolean;
}

export interface FlowFitResult {
  profile: TaskProfile;
  ranked: RankedFlowFit[];
  recommended?: RankedFlowFit;
  offerDesigner: boolean;
  floor: number;
  nearMisses: string[];
}

const rounded = (value: number, places = 3): number => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

const clamp = (value: number): number => Math.max(0, Math.min(1, value));

function library(projectId?: string): Graph[] {
  const byId = new Map<string, Graph>();
  for (const graph of [...TEMPLATES, ...listGraphs(projectId)]) {
    if (graph.evolutionExempt || graph.evolutionStatus === "draft") continue;
    byId.set(graph.id, graph);
  }
  return [...byId.values()];
}

const INTENT_CATEGORIES: Record<NonNullable<Graph["preset"]>["intent"], string[]> = {
  adaptive: ["feature-implementation", "architecture-design", "general"],
  balanced: ["feature-implementation", "bug-fix", "refactor", "testing", "documentation"],
  deliberation: ["architecture-design", "research", "code-review"],
  confidence: ["security", "architecture-design", "code-review"],
  throughput: ["quick-change", "testing", "documentation", "refactor"],
  resilience: ["devops-infrastructure", "backend-api", "general"],
  direct: ["quick-change", "general"],
};

function metadataMatches(graph: Graph, profile: TaskProfile): boolean {
  const tags = graph.preset?.categories ?? (graph.preset ? INTENT_CATEGORIES[graph.preset.intent] : []);
  return profile.categories.some((category) => tags.includes(category))
    || (profile.complexity >= 4 && graph.preset?.intent === "confidence")
    || (profile.parallelBeneficial && graph.preset?.intent === "deliberation");
}

function taskWeight(prompt: string, target: TaskProfile): number {
  const observed = classifyTask(prompt);
  const category = observed.primaryCategory === target.primaryCategory
    ? 1
    : observed.categories.some((item) => target.categories.includes(item))
      ? 0.72
      : observed.kind === target.kind ? 0.32 : 0.08;
  const complexity = 0.5 ** (Math.abs(observed.complexity - target.complexity) / 2);
  return category * complexity;
}

function outcomeValue(outcome: RunOutcome): number {
  if (outcome === "delivered") return 1;
  if (outcome === "advisory") return 0.28;
  return 0;
}

function scopeOf(graph: Graph): RankedFlowFit["scope"] {
  return graph.builtin ? "builtin" : graph.projectId ? "project" : "global";
}

export function rankFlowsForTask(options: {
  prompt: string;
  promptProfile?: TaskProfile;
  projectId?: string;
  projectKey?: string;
  at?: number;
  floor?: number;
}): FlowFitResult {
  const profile = options.promptProfile ?? classifyTask(options.prompt);
  const at = options.at ?? Date.now();
  const floor = options.floor ?? FLOW_FIT_SCORE_FLOOR;
  const normalizedProject = options.projectKey ? projectKeyFor(options.projectKey) : undefined;
  const runs = listRuns().filter((run) => run.outcome !== undefined);

  const ranked = library(options.projectId).map((graph): RankedFlowFit => {
    const scope = scopeOf(graph);
    const relevant = runs.filter((run) => run.graphId === graph.id && (
      scope !== "project" || (normalizedProject !== undefined && run.learningProjectKey === normalizedProject)
    ));
    let effective = 0;
    let weightedOutcome = 0;
    let delivered = 0;
    let advisory = 0;
    let needsOperator = 0;
    let displaySamples = 0;
    for (const run of relevant) {
      const match = taskWeight(run.prompt, profile);
      const age = Math.max(0, at - (run.endedAt ?? run.updatedAt ?? run.startedAt));
      const decay = 0.5 ** (age / (COMPETENCE_HALF_LIFE_DAYS * DAY));
      const weight = match * decay;
      effective += weight;
      weightedOutcome += outcomeValue(run.outcome!) * weight;
      if (match >= 0.3) {
        displaySamples += 1;
        if (run.outcome === "delivered") delivered += 1;
        else if (run.outcome === "advisory") advisory += 1;
        else needsOperator += 1;
      }
    }
    const metadataMatch = metadataMatches(graph, profile);
    if (effective < 0.35) {
      const score = metadataMatch ? 0.46 : 0.22;
      return {
        graphId: graph.id,
        name: graph.name,
        scope,
        ...(graph.projectId ? { projectId: graph.projectId } : {}),
        score,
        confidence: 0.08,
        interval: { low: 0.05, high: metadataMatch ? 0.72 : 0.58 },
        samples: displaySamples,
        delivered,
        advisory,
        needsOperator,
        evidence: metadataMatch
          ? `metadata match for ${profile.primaryCategory}; run evidence is still thin`
          : "no matching outcome evidence or preset category",
        metadataMatch,
      };
    }
    const posterior = (weightedOutcome + 0.5) / (effective + 1);
    const confidence = clamp(1 - Math.exp(-effective / 4));
    const radius = 1.96 * Math.sqrt(Math.max(0, posterior * (1 - posterior)) / Math.max(1, effective + 1));
    const score = clamp(posterior * (0.72 + confidence * 0.28) + (metadataMatch ? 0.035 : 0));
    const locality = scope === "project" ? " here" : "";
    return {
      graphId: graph.id,
      name: graph.name,
      scope,
      ...(graph.projectId ? { projectId: graph.projectId } : {}),
      score: rounded(score),
      confidence: rounded(confidence),
      interval: { low: rounded(clamp(posterior - radius)), high: rounded(clamp(posterior + radius)) },
      samples: displaySamples,
      delivered,
      advisory,
      needsOperator,
      evidence: `${delivered}/${Math.max(1, displaySamples)} delivered ${profile.primaryCategory} task${displaySamples === 1 ? "" : "s"}${locality}`,
      metadataMatch,
    };
  }).sort((left, right) => right.score - left.score || right.confidence - left.confidence || left.name.localeCompare(right.name));
  const first = ranked[0];
  const recommended = first && first.score >= floor ? first : undefined;
  return {
    profile,
    ranked,
    ...(recommended ? { recommended } : {}),
    offerDesigner: !recommended,
    floor,
    nearMisses: ranked.slice(0, 3).map((item) => item.graphId),
  };
}
