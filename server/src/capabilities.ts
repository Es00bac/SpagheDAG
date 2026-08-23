import type {
  ModelCapabilityProfile,
  ModelCompetence,
  ModelStrength,
  ProviderId,
  ProviderInfo,
} from "./types.js";
import type { ProviderScheduleSnapshot } from "./scheduler.js";

export type TaskKind =
  | "simple"
  | "text-code"
  | "architecture"
  | "review"
  | "research"
  | "multimodal"
  | "general";

export type TaskCategory =
  | "flow-steward"
  | "flow-designer"
  | "quick-change"
  | "bug-fix"
  | "feature-implementation"
  | "refactor"
  | "testing"
  | "writing"
  | "documentation"
  | "frontend-ui"
  | "backend-api"
  | "data-database"
  | "devops-infrastructure"
  | "security"
  | "architecture-design"
  | "code-review"
  | "research"
  | "multimodal"
  | "general";

export interface TaskProfile {
  kind: TaskKind;
  primaryCategory: TaskCategory;
  categories: TaskCategory[];
  complexity: number;
  needsBrowser: boolean;
  needsVision: boolean;
  longHorizon: boolean;
  parallelBeneficial: boolean;
  highRisk: boolean;
  signals: string[];
}

export interface AdaptiveSubtask {
  id: string;
  title: string;
  goal: string;
  kind: TaskKind;
  complexity: number;
  dependsOn: string[];
  readOnly: boolean;
  needsBrowser: boolean;
  needsVision: boolean;
}

export type AdaptiveStage = "route" | "plan" | "propose" | "judge" | "execute" | "verify";
export type AdaptiveStrategy = "balanced" | "quality" | "throughput";

export interface RankedModel {
  profile: ModelCapabilityProfile;
  effort?: string;
  effortReason?: string;
  score: number;
  reasons: string[];
}

type Scores = ModelCapabilityProfile["scores"];
const score = (
  routing: number,
  coding: number,
  textCoding: number,
  planning: number,
  review: number,
  longHorizon: number,
  vision: number,
  research: number,
  speed: number,
): Scores => ({
  routing,
  coding,
  "text-coding": textCoding,
  planning,
  review,
  "long-horizon": longHorizon,
  vision,
  research,
  speed,
});

function model(
  provider: ProviderId,
  id: string,
  label: string,
  reasoningLevels: string[],
  strengths: ModelStrength[],
  scores: Scores,
  note: string,
  options: { defaultEffort?: string; agentic?: boolean; image?: boolean } = {},
): ModelCapabilityProfile {
  return {
    provider,
    id,
    label,
    reasoningLevels,
    ...(options.defaultEffort ? { defaultEffort: options.defaultEffort } : {}),
    modalities: ["text", ...(options.image === false ? [] : (["image"] as const)), "browser"],
    strengths,
    scores,
    agentic: options.agentic ?? true,
    note,
  };
}

const CLAUDE_EFFORT = ["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORT = ["low", "medium", "high", "xhigh", "max", "ultra"];
const KIMI_EFFORT = ["low", "high", "max"];
const GLM_EFFORT = ["minimal", "low", "medium", "high", "xhigh", "max"];

export const MODEL_CAPABILITIES: ModelCapabilityProfile[] = [
  model("claude", "default", "Claude default", CLAUDE_EFFORT, ["routing", "coding", "planning", "review"], score(4, 4, 4, 4, 4, 4, 4, 4, 3), "Claude chooses the current default model.", { defaultEffort: "high" }),
  model("claude", "opus[1m]", "Claude Opus 5 · 1M", CLAUDE_EFFORT, ["planning", "review", "long-horizon", "coding"], score(4, 5, 4, 5, 5, 5, 5, 5, 2), "Deep implementation, review, and long-context reasoning.", { defaultEffort: "high" }),
  model("claude", "claude-fable-5[1m]", "Claude Fable 5 · 1M", CLAUDE_EFFORT, ["planning", "review", "long-horizon"], score(4, 5, 4, 5, 5, 5, 5, 5, 1), "Reserve for the hardest architecture and long-horizon planning stages.", { defaultEffort: "max" }),
  model("claude", "sonnet", "Claude Sonnet 5", CLAUDE_EFFORT, ["coding", "planning", "review"], score(4, 4, 4, 4, 4, 4, 4, 4, 4), "Strong routine coding, planning, and review.", { defaultEffort: "high" }),
  model("claude", "haiku", "Claude Haiku 4.5", CLAUDE_EFFORT, ["routing", "research"], score(5, 3, 3, 3, 3, 2, 3, 4, 5), "Fast classification and lightweight tasks.", { defaultEffort: "low" }),

  model("codex", "gpt-5.6-sol", "GPT-5.6 Sol", CODEX_EFFORT, ["coding", "planning", "review", "vision", "long-horizon"], score(4, 5, 4, 5, 5, 5, 5, 5, 2), "Frontier agentic coding, visual implementation, and independent verification.", { defaultEffort: "high" }),
  model("codex", "gpt-5.6-terra", "GPT-5.6 Terra", CODEX_EFFORT, ["routing", "coding", "planning", "review"], score(5, 4, 4, 4, 4, 4, 4, 4, 4), "Balanced agentic coding for everyday work.", { defaultEffort: "medium" }),
  model("codex", "gpt-5.6-luna", "GPT-5.6 Luna", CODEX_EFFORT, ["routing", "coding"], score(5, 3, 3, 3, 3, 2, 3, 3, 5), "Fast, high-volume execution for simpler stages.", { defaultEffort: "low" }),
  model("codex", "gpt-5.5", "GPT-5.5", CODEX_EFFORT, ["coding", "planning", "review"], score(4, 4, 4, 4, 4, 4, 4, 4, 3), "General high-capability coding model.", { defaultEffort: "high" }),
  model("codex", "gpt-5.4", "GPT-5.4", CODEX_EFFORT, ["coding", "planning", "review"], score(4, 4, 4, 4, 4, 4, 4, 4, 3), "General coding and reasoning model.", { defaultEffort: "high" }),
  model("codex", "gpt-5.4-mini", "GPT-5.4 mini", CODEX_EFFORT, ["routing", "coding"], score(5, 3, 3, 3, 3, 2, 3, 3, 5), "Fast routine coding and routing.", { defaultEffort: "medium" }),
  model("codex", "gpt-5.3-codex-spark", "GPT-5.3 Codex Spark", CODEX_EFFORT, ["routing", "coding"], score(5, 4, 4, 3, 3, 3, 3, 3, 5), "Fast coding-specialized execution.", { defaultEffort: "medium" }),

  model("kimi", "kimi-code/k3", "Kimi K3", KIMI_EFFORT, ["coding", "planning", "review", "long-horizon"], score(4, 5, 5, 4, 4, 4, 4, 4, 3), "High-capability agentic coding and general reasoning.", { defaultEffort: "high" }),
  model("kimi", "kimi-code/k3-256k", "Kimi K3 · 256K", KIMI_EFFORT, ["coding", "planning", "long-horizon", "review"], score(4, 5, 5, 4, 4, 5, 4, 4, 2), "Long-context agentic coding and repository-scale analysis.", { defaultEffort: "high" }),
  model("kimi", "kimi-code/kimi-for-coding", "Kimi K2.7 Coding", KIMI_EFFORT, ["coding", "text-coding"], score(4, 4, 5, 3, 3, 3, 3, 3, 4), "Focused coding model for implementation work.", { defaultEffort: "high" }),
  model("kimi", "kimi-code/kimi-for-coding-highspeed", "Kimi K2.7 Coding · high speed", KIMI_EFFORT, ["routing", "coding", "text-coding"], score(5, 4, 4, 3, 3, 3, 3, 3, 5), "Fast focused coding and routing.", { defaultEffort: "low" }),

  model("glm", "glm-5.3", "GLM-5.3", GLM_EFFORT, ["coding", "text-coding", "planning", "review", "long-horizon"], score(4, 5, 5, 4, 4, 5, 3, 4, 4), "First-choice text-heavy coding, debugging, refactoring, and sustained implementation.", { defaultEffort: "high" }),
  model("glm", "glm-5-turbo", "GLM-5 Turbo", GLM_EFFORT, ["routing", "coding", "text-coding"], score(5, 4, 5, 3, 3, 4, 3, 3, 5), "Fast text-heavy coding and implementation.", { defaultEffort: "medium" }),
  model("glm", "glm-4.7", "GLM-4.7", GLM_EFFORT, ["coding", "text-coding", "review"], score(4, 4, 4, 3, 4, 3, 3, 3, 4), "Reliable coding and review capacity.", { defaultEffort: "high" }),
];

const KIMI_API_IDS = new Map([
  ["kimi-code/k3", "k3"],
  ["kimi-code/k3-256k", "k3-256k"],
  ["kimi-code/kimi-for-coding", "kimi-for-coding"],
  ["kimi-code/kimi-for-coding-highspeed", "kimi-for-coding-highspeed"],
]);

export const KIMI_API_CAPABILITIES: ModelCapabilityProfile[] = MODEL_CAPABILITIES
  .filter((profile) => profile.provider === "kimi")
  .map((profile) => ({
    ...profile,
    provider: "kimi-api",
    id: KIMI_API_IDS.get(profile.id)!,
    label: `${profile.label} · API`,
    agentic: false,
    modalities: ["text"],
    note: `${profile.note} Tool-less API transport for routing, proposals, and review.`,
  }));

export function capabilitiesFor(provider: ProviderId): ModelCapabilityProfile[] {
  return provider === "kimi-api"
    ? KIMI_API_CAPABILITIES
    : MODEL_CAPABILITIES.filter((profile) => profile.provider === provider);
}

export function classifyTask(
  prompt: string,
  hints: { needsVision?: boolean; referenceSignals?: string[] } = {},
): TaskProfile {
  const text = prompt.toLowerCase();
  const signals: string[] = [];
  const code = /\b(code|coding|implement|bug|debug|refactor|typescript|javascript|python|rust|java|repository|repo|test|build|compile|api|database|function|class)\b/.test(text);
  const architecture = /\b(architect|architecture|system design|redesign|migration|long[- ]horizon|orchestrat|distributed|cross[- ]cutting)\b/.test(text);
  const review = /\b(review|audit|verify|validate|critique|security|threat model)\b/.test(text);
  const research = /\b(research|browse|browser|website|web search|sources?|latest|current|compare products?)\b/.test(text);
  const vision = hints.needsVision === true || /\b(image|screenshot|visual|vision|photo|diagram|figma|canvas|video)\b/.test(text);
  const exact = /\b(reply exactly|answer only|rename|typo|one[- ]line|small change|quick fix)\b/.test(text);
  const risky = /\b(security|authentication|authorization|payment|billing|delete|destructive|production|deploy|migration|privacy)\b/.test(text);
  const parallel = /\b(compare|alternatives?|independent|parallel|trade[- ]offs?|multiple approaches|architecture|ambiguous|investigate)\b/.test(text);
  const categorySignals: Array<[TaskCategory, RegExp]> = [
    ["flow-steward", /(?:<spaghedag-flow-evolution>[^<]*"kind":"steward"|# flow steward operation)/],
    ["flow-designer", /(?:<spaghedag-flow-evolution>[^<]*"kind":"designer"|# flow designer operation)/],
    ["security", /\b(security|authentication|authorization|permissions?|privacy|vulnerabilit|threat model|secrets?)\b/],
    ["bug-fix", /\b(bug|debug|fix|regression|broken|crash|error|failure|incorrect)\b/],
    ["testing", /\b(test|tests|testing|coverage|fixture|mock|assert|verification suite)\b/],
    ["refactor", /\b(refactor|cleanup|restructure|rename|extract|simplif|technical debt)\b/],
    ["frontend-ui", /\b(frontend|ui|ux|react|vue|svelte|css|layout|component|browser interface|design system)\b/],
    ["backend-api", /\b(backend|server|api|endpoint|fastify|express|service|websocket|rpc)\b/],
    ["data-database", /\b(database|sqlite|postgres|mysql|schema|migration|query|sql|data model)\b/],
    ["writing", /\b(novel|chapter|manuscript|story|fiction|screenplay|essay|creative writing|book)\b/],
    ["documentation", /\b(documentation|docs?|readme|guide|tutorial|copywriting|comment)\b/],
    ["devops-infrastructure", /\b(devops|ci|cd|deploy|docker|container|kubernetes|terraform|infrastructure|build pipeline|release)\b/],
    ["architecture-design", /\b(architect|architecture|system design|redesign|orchestrat|distributed|cross[- ]cutting)\b/],
    ["code-review", /\b(code review|review|audit|critique|validate|verify)\b/],
    ["research", /\b(research|browse|website|web search|sources?|latest|investigate|compare products?)\b/],
    ["multimodal", /\b(image|screenshot|visual|vision|photo|diagram|figma|canvas|video)\b/],
    ["feature-implementation", /\b(implement|build|create|add|feature|integrate|support)\b/],
    ["quick-change", /\b(reply exactly|answer only|typo|one[- ]line|small change|quick fix)\b/],
  ];
  const categories = categorySignals
    .filter(([, pattern]) => pattern.test(text))
    .map(([category]) => category);
  if (vision && !categories.includes("multimodal")) categories.unshift("multimodal");
  if (categories.length === 0) categories.push("general");
  const steps = (prompt.match(/(?:^|\n)\s*(?:[-*]|\d+[.)])\s/gm) ?? []).length;
  let complexity = exact ? 1 : 2;
  if (prompt.length > 900) complexity += 1;
  if (prompt.length > 2600) complexity += 1;
  if (steps >= 4) complexity += 1;
  if (architecture) complexity += 2;
  if (risky) complexity += 1;
  complexity = Math.max(1, Math.min(5, complexity));
  if (code) signals.push("code");
  if (architecture) signals.push("architecture");
  if (review) signals.push("review");
  if (research) signals.push("browser/research");
  if (vision) signals.push(hints.needsVision ? "vision reference" : "vision");
  signals.push(...(hints.referenceSignals ?? []).slice(0, 20));
  if (risky) signals.push("high-risk");
  if (steps >= 4) signals.push(`${steps} explicit steps`);
  const kind: TaskKind = exact
    ? "simple"
    : vision
      ? "multimodal"
    : architecture
      ? "architecture"
      : review
        ? "review"
        : research
          ? "research"
          : code
            ? "text-code"
            : "general";
  return {
    kind,
    primaryCategory: categories[0]!,
    categories: [...new Set(categories)],
    complexity,
    needsBrowser: research,
    needsVision: vision,
    longHorizon: architecture || complexity >= 4 || steps >= 5,
    parallelBeneficial: parallel || complexity >= 5,
    highRisk: risky,
    signals,
  };
}

const TASK_KINDS = new Set<TaskKind>([
  "simple",
  "text-code",
  "architecture",
  "review",
  "research",
  "multimodal",
  "general",
]);

/** Parse the bounded manifest requested from a long-horizon planner. The
 * harness treats prose outside the marker as human-readable guidance and
 * falls back safely when a model does not emit valid structured data. */
export function parseAdaptivePlan(text: string): AdaptiveSubtask[] {
  const marked = text.match(/<adaptive-plan>\s*([\s\S]*?)\s*<\/adaptive-plan>/i)?.[1];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const candidate = marked ?? fenced;
  if (!candidate) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return [];
  }
  const object = typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : {};
  if (!Array.isArray(object.subtasks)) return [];
  const rows: AdaptiveSubtask[] = [];
  const ids = new Set<string>();
  for (const [index, value] of object.subtasks.slice(0, 24).entries()) {
    if (typeof value !== "object" || value === null) continue;
    const row = value as Record<string, unknown>;
    const rawId = typeof row.id === "string" ? row.id.trim() : `task-${index + 1}`;
    const id = rawId.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 64) || `task-${index + 1}`;
    if (ids.has(id)) continue;
    ids.add(id);
    const goal = typeof row.goal === "string" ? row.goal.trim() : "";
    if (!goal) continue;
    const rawKind = typeof row.kind === "string" ? row.kind as TaskKind : "general";
    const kind = TASK_KINDS.has(rawKind) ? rawKind : "general";
    const numericComplexity = Number(row.complexity);
    rows.push({
      id,
      title: typeof row.title === "string" && row.title.trim() ? row.title.trim().slice(0, 120) : goal.slice(0, 120),
      goal,
      kind,
      complexity: Number.isFinite(numericComplexity) ? Math.max(1, Math.min(5, Math.round(numericComplexity))) : 3,
      dependsOn: Array.isArray(row.dependsOn)
        ? row.dependsOn.filter((item): item is string => typeof item === "string").slice(0, 24)
        : [],
      readOnly: row.readOnly === true,
      needsBrowser: row.needsBrowser === true,
      needsVision: row.needsVision === true,
    });
  }
  const validIds = new Set(rows.map((row) => row.id));
  return rows.map((row) => ({
    ...row,
    dependsOn: row.dependsOn.filter((id) => id !== row.id && validIds.has(id)),
  }));
}

export function profileForSubtask(subtask: AdaptiveSubtask, parent: TaskProfile): TaskProfile {
  const classified = classifyTask(subtask.goal);
  return {
    kind: subtask.kind,
    primaryCategory: classified.primaryCategory,
    categories: classified.categories,
    complexity: subtask.complexity,
    needsBrowser: subtask.needsBrowser,
    needsVision: subtask.needsVision,
    longHorizon: subtask.complexity >= 4 || subtask.kind === "architecture",
    parallelBeneficial: false,
    highRisk: parent.highRisk,
    signals: [`planned subtask ${subtask.id}`, subtask.readOnly ? "read-only" : "workspace mutation allowed"],
  };
}

function stageWeights(stage: AdaptiveStage, task: TaskProfile): Partial<Record<keyof Scores, number>> {
  if (stage === "route") return { routing: 5, speed: 3 };
  if (stage === "plan") return { planning: 5, "long-horizon": task.longHorizon ? 4 : 1, review: 1 };
  if (stage === "judge") return { review: 5, planning: 3, "long-horizon": task.longHorizon ? 2 : 0 };
  if (stage === "verify") return { review: 5, coding: task.kind === "text-code" ? 2 : 1, vision: task.needsVision ? 4 : 0 };
  const codingWeight = task.kind === "text-code" || task.kind === "architecture" ? 4 : 2;
  return {
    coding: codingWeight,
    "text-coding": task.kind === "text-code" ? 5 : task.kind === "architecture" ? 3 : 1,
    planning: stage === "propose" ? 3 : 1,
    "long-horizon": task.longHorizon ? 3 : 0,
    vision: task.needsVision ? 5 : 0,
    research: task.kind === "research" ? 4 : 0,
    speed: task.complexity <= 2 ? 3 : 1,
  };
}

function desiredEffort(profile: ModelCapabilityProfile, task: TaskProfile, stage: AdaptiveStage): { effort?: string; effortReason?: string } {
  const levels = profile.reasoningLevels;
  if (levels.length === 0) return {};
  let desired: string;
  let reason: string;
  if (stage === "route") {
    desired = "low";
    reason = "Routing is bounded classification work, so low reasoning preserves capacity.";
  } else if (task.complexity >= 5 || (stage === "plan" && task.longHorizon)) {
    desired = "max";
    reason = task.complexity >= 5
      ? "Maximum reasoning is reserved for complexity-5 work."
      : "Long-horizon planning needs the model's deepest available planning budget.";
  } else if (task.complexity >= 4 || stage === "judge" || stage === "verify") {
    desired = "high";
    reason = stage === "judge" || stage === "verify"
      ? "Independent judgment and verification use high reasoning to reduce false confidence."
      : "Complexity-4 work benefits from high reasoning without paying the maximum tier.";
  } else if (task.kind === "simple") {
    desired = "low";
    reason = "The task is classified as simple, so additional reasoning is unlikely to repay its cost.";
  } else {
    desired = profile.defaultEffort ?? "medium";
    reason = `The model's ${desired} default matches a routine ${stage} stage at complexity ${task.complexity}.`;
  }
  if (levels.includes(desired)) return { effort: desired, effortReason: reason };
  const order = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
  const desiredIndex = order.indexOf(desired);
  const effort = [...levels].sort((a, b) => Math.abs(order.indexOf(a) - desiredIndex) - Math.abs(order.indexOf(b) - desiredIndex))[0];
  return effort ? { effort, effortReason: `${reason} ${profile.label} does not expose ${desired}, so ${effort} is the closest supported level.` } : {};
}

export function rankModels(options: {
  providers: ProviderInfo[];
  schedule: ProviderScheduleSnapshot[];
  task: TaskProfile;
  stage: AdaptiveStage;
  strategy?: AdaptiveStrategy;
  excludeProviders?: ProviderId[];
  learned?: ModelCompetence[];
}): RankedModel[] {
  const configured = new Set(options.providers.filter((provider) => provider.configured).map((provider) => provider.id));
  const family = (provider: ProviderId): ProviderId => provider === "kimi-api" ? "kimi" : provider;
  const excluded = new Set((options.excludeProviders ?? []).map(family));
  const schedules = new Map(options.schedule.map((item) => [item.provider, item]));
  const weights = stageWeights(options.stage, options.task);
  const profiles = options.providers.flatMap((provider) => provider.modelProfiles);
  const learned = new Map<string, ModelCompetence[]>();
  for (const item of options.learned ?? []) {
    const key = `${item.provider}/${item.model}`;
    learned.set(key, [...(learned.get(key) ?? []), item]);
  }
  return profiles
    .filter((profile) => configured.has(profile.provider) && !excluded.has(family(profile.provider)))
    .filter((profile) => options.stage !== "execute" || profile.agentic)
    .filter((profile) => !options.task.needsVision || profile.modalities.includes("image"))
    .filter((profile) => {
      const state = schedules.get(profile.provider);
      return !state || state.available;
    })
    .map((profile) => {
      const reasons: string[] = [];
      const effortChoice = desiredEffort(profile, options.task, options.stage);
      let total = 0;
      for (const [key, weight] of Object.entries(weights) as Array<[keyof Scores, number]>) {
        if (!weight) continue;
        total += profile.scores[key] * weight;
      }
      if (options.task.kind === "text-code" && profile.strengths.includes("text-coding")) {
        total += 8;
        reasons.push("text-heavy coding specialist");
      }
      if (options.task.longHorizon && profile.strengths.includes("long-horizon")) {
        total += 5;
        reasons.push("long-horizon strength");
      }
      const state = schedules.get(profile.provider);
      if (state) {
        const load = (state.active + state.queued) / Math.max(1, state.maxConcurrent);
        total -= load * 12;
        reasons.push(load === 0 ? "capacity free" : `${state.active} active, ${state.queued} queued`);
      }
      if (options.strategy === "throughput") total += profile.scores.speed * 4;
      if (options.strategy === "quality") total -= profile.scores.speed >= 5 ? 1 : 0;
      const evidenceRows = learned.get(`${profile.provider}/${profile.id}`) ?? [];
      const evidence = evidenceRows.find((item) => item.effort === effortChoice.effort)
        ?? [...evidenceRows].sort((a, b) => b.confidence - a.confidence || b.effectiveSamples - a.effectiveSamples)[0];
      if (evidence) {
        // Learned evidence is deliberately capped. It can reorder close
        // candidates, never erase the declared capability prior or eject a
        // model from future exploration.
        total += Math.max(-8, Math.min(8, evidence.adjustment));
        if (evidence.confidence >= 0.12) {
          reasons.push(
            `learned ${evidence.taskCategory}/${evidence.projectArea}/${evidence.stage}/${evidence.effort} fit ${evidence.adjustment >= 0 ? "+" : ""}${evidence.adjustment.toFixed(1)} (${evidence.exactSamples} exact, ${evidence.samples} total samples, ${Math.round(evidence.confidence * 100)}% confidence)`,
          );
        }
        if (options.strategy !== "quality" && evidence.confidence >= 0.35) {
          const efficiencyPenalty = Math.min(2.5, Math.log10(Math.max(10, evidence.averageTokens + evidence.averageDurationMs / 50_000)) * 0.55);
          total -= efficiencyPenalty;
          reasons.push("observed time/token efficiency");
        }
      } else {
        reasons.push("unobserved here; retains prior and exploration eligibility");
      }
      reasons.unshift(`${options.stage} capability match`);
      return {
        profile,
        ...effortChoice,
        score: Math.round(total * 10) / 10,
        reasons,
      };
    })
    .sort((a, b) => b.score - a.score || a.profile.provider.localeCompare(b.profile.provider) || a.profile.id.localeCompare(b.profile.id));
}
