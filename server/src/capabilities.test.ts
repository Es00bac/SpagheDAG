import assert from "node:assert/strict";
import { test } from "node:test";
import {
  capabilitiesFor,
  classifyTask,
  parseAdaptivePlan,
  profileForSubtask,
  rankModels,
} from "./capabilities.js";
import type { ProviderId, ProviderInfo } from "./types.js";
import type { ProviderScheduleSnapshot } from "./scheduler.js";

const IDS: ProviderId[] = ["claude", "codex", "kimi", "kimi-api", "glm"];

function providers(): ProviderInfo[] {
  return IDS.map((id) => {
    const modelProfiles = capabilitiesFor(id);
    return {
      id,
      configured: true,
      models: modelProfiles.map((profile) => profile.id),
      reasoningLevels: [...new Set(modelProfiles.flatMap((profile) => profile.reasoningLevels))],
      modelProfiles,
    };
  });
}

function schedule(unavailable?: ProviderId): ProviderScheduleSnapshot[] {
  return IDS.map((provider) => ({
    provider,
    active: 0,
    queued: 0,
    maxConcurrent: 2,
    available: provider !== unavailable,
  }));
}

test("task profiling separates simple, text-code, and long-horizon work", () => {
  assert.equal(classifyTask("Reply exactly OK").kind, "simple");
  assert.equal(classifyTask("Debug and refactor this TypeScript repository").kind, "text-code");
  const architecture = classifyTask("Redesign the distributed architecture for a long-horizon migration with multiple steps");
  assert.equal(architecture.kind, "architecture");
  assert.equal(architecture.longHorizon, true);
  assert.ok(architecture.complexity >= 4);
});

test("verified reference hints make visually silent prompts multimodal", () => {
  const task = classifyTask("Please inspect the attached artifact.", {
    needsVision: true,
    referenceSignals: ["reference:upload"],
  });
  assert.equal(task.kind, "multimodal");
  assert.equal(task.needsVision, true);
  assert.equal(task.primaryCategory, "multimodal");
  assert.ok(task.signals.includes("vision reference"));
});

test("GLM is the first-choice executor for text-heavy coding", () => {
  const task = classifyTask("Implement and debug a TypeScript API refactor across the repository");
  const ranked = rankModels({ providers: providers(), schedule: schedule(), task, stage: "execute" });
  assert.equal(ranked[0]?.profile.provider, "glm");
  assert.equal(ranked[0]?.profile.id, "glm-5.3");
  assert.equal(ranked[0]?.effort, "high");
});

test("hard long-horizon planning selects Fable while verification can select Sol", () => {
  const task = classifyTask("Architect a long-horizon repository migration with independent alternatives and security review");
  const planner = rankModels({ providers: providers(), schedule: schedule(), task, stage: "plan", strategy: "quality" });
  assert.equal(planner[0]?.profile.id, "claude-fable-5[1m]");
  assert.equal(planner[0]?.effort, "max");
  const verifier = rankModels({
    providers: providers(),
    schedule: schedule(),
    task,
    stage: "verify",
    excludeProviders: ["claude", "glm"],
  });
  assert.equal(verifier[0]?.profile.id, "gpt-5.6-sol");
});

test("live cooldown state removes a provider and every harness keeps its reasoning ladder", () => {
  const task = classifyTask("Refactor the text-only JavaScript implementation");
  const ranked = rankModels({ providers: providers(), schedule: schedule("glm"), task, stage: "execute" });
  assert.notEqual(ranked[0]?.profile.provider, "glm");
  assert.deepEqual(capabilitiesFor("glm")[0]?.reasoningLevels, ["minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(capabilitiesFor("kimi")[0]?.reasoningLevels, ["low", "high", "max"]);
  assert.deepEqual(capabilitiesFor("codex")[0]?.reasoningLevels, ["low", "medium", "high", "xhigh", "max", "ultra"]);
});

test("structured long-horizon plans are bounded, dependency-safe, and independently profiled", () => {
  const plan = parseAdaptivePlan(`prose\n<adaptive-plan>{"subtasks":[
    {"id":"inspect","title":"Inspect","goal":"Inspect configuration","kind":"simple","complexity":1,"dependsOn":[],"readOnly":true},
    {"id":"implement","title":"Implement","goal":"Refactor the TypeScript router","kind":"text-code","complexity":4,"dependsOn":["inspect","missing"],"readOnly":false}
  ]}</adaptive-plan>`);
  assert.equal(plan.length, 2);
  assert.deepEqual(plan[1]?.dependsOn, ["inspect"]);
  const profile = profileForSubtask(plan[1]!, classifyTask("Architect and implement a migration"));
  assert.equal(profile.kind, "text-code");
  assert.equal(profile.complexity, 4);
  assert.equal(profile.longHorizon, true);
});
