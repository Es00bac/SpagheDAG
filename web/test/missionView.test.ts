import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MissionView, deriveMissionStages } from "../src/components/MissionView";
import type { Graph, GraphNode } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

function node(id: string, type: GraphNode["type"], label: string, config: GraphNode["config"] = {}, parentLoopId?: string): GraphNode {
  return { id, type, label, config, position: { x: 0, y: 0 }, ...(parentLoopId ? { parentLoopId } : {}) };
}

function missionGraph(): Graph {
  return {
    id: "mission-fixture",
    name: "Mission fixture",
    preset: {
      intent: "adaptive",
      summary: "Fixture flow for the mission-card view.",
      recommendedFor: "tests",
      cost: "adaptive",
      latency: "adaptive",
      learning: "selective",
      stages: ["Take the task", "Check the queue", "Deliberate", "Execute the plan"],
      stageNodeIds: [
        ["in"],
        ["gate", "length"],
        ["lanes", "judge"],
        ["exec"],
      ],
    },
    nodes: [
      node("in", "input", "Task request"),
      node("loop", "loop-region", "Work loop", { loop: { maxIterations: 12, entries: [], exits: [] } } as GraphNode["config"]),
      node("gate", "fact-gate", "Is the queue empty?", {}, "loop"),
      node("length", "list-length", "Count work", {}, "loop"),
      node("lanes", "model-map", "Run visible proposal lanes", { modelMap: { stage: "propose", maxCandidates: 3, maxParallel: 3, failurePolicy: "allow-partial" } }, "loop"),
      node("judge", "synthesis-judge", "Compare and attribute", {}, "loop"),
      node("exec", "model-map", "Execute the accepted plan", { modelMap: { stage: "execute", maxCandidates: 1, maxParallel: 1, failurePolicy: "require-all" } }, "loop"),
    ],
    edges: [],
  };
}

test("deriveMissionStages folds plumbing and classifies families from members", () => {
  const stages = deriveMissionStages(missionGraph());
  assert.ok(stages);
  assert.equal(stages.length, 4);
  assert.equal(stages[0]!.family, "io");
  assert.equal(stages[1]!.checkpoint, true, "plumbing-only stage renders as a checkpoint");
  assert.deepEqual(stages[2]!.members, ["Run visible proposal lanes", "Compare and attribute"]);
  assert.equal(stages[2]!.family, "judge");
  assert.equal(stages[3]!.family, "execute");
  assert.deepEqual(stages[3]!.loop, { loopId: "loop", maxIterations: 12 });
});

test("deriveMissionStages requires matching preset stage metadata", () => {
  const bare = { ...missionGraph(), preset: undefined };
  assert.equal(deriveMissionStages(bare), undefined);
  const mismatched = missionGraph();
  mismatched.preset!.stages = ["only-one"];
  assert.equal(deriveMissionStages(mismatched), undefined);
});

test("MissionView renders cards left to right with loop badge and hides wiring names", () => {
  const markup = renderToStaticMarkup(React.createElement(MissionView, { graph: missionGraph() }));
  assert.match(markup, /Fixture flow for the mission-card view\./);
  assert.match(markup, /Take the task/);
  assert.match(markup, /mission-checkpoint/);
  assert.match(markup, /Run visible proposal lanes/);
  assert.match(markup, /Execute the accepted plan/);
  assert.match(markup, /mission-family-execute/);
  assert.match(markup, /up to 12×/);
  assert.doesNotMatch(markup, /Is the queue empty\?/, "plumbing labels stay folded");
  assert.doesNotMatch(markup, /Count work/);
});
