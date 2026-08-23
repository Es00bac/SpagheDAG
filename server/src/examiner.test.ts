import assert from "node:assert/strict";
import test from "node:test";
import { parseRubricExaminerResponse } from "./engine.js";
import type { RoutingEvidenceRef } from "./types.js";

const evidence: RoutingEvidenceRef[] = [
  { evidenceId: "test-1", kind: "test", summary: "All focused tests passed." },
  { evidenceId: "event-9", kind: "event", summary: "The bounded loop reached its completion gate.", eventSeq: 9 },
];

test("rubric examiner accepts only a threshold-consistent typed assessment with supplied evidence", () => {
  const result = parseRubricExaminerResponse({
    nodeId: "examiner",
    response: '<assessment>{"verdict":"pass","score":0.82,"reason":"The implementation satisfies the rubric.","evidenceIds":["test-1","event-9"]}</assessment>',
    passThreshold: 0.8,
    evidence,
    activationId: "activation-1",
    iterationId: "iteration-2",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.assessment.verdict, "pass");
  assert.equal(result.assessment.score, 0.82);
  assert.deepEqual(result.assessment.evidence, evidence);
  assert.match(result.assessment.assessmentId, /^assessment_[0-9a-f]{64}$/);
});

test("rubric examiner rejects contradictory verdicts and invented evidence", () => {
  const contradiction = parseRubricExaminerResponse({
    nodeId: "examiner",
    response: '<assessment>{"verdict":"pass","score":0.4,"reason":"Contradiction.","evidenceIds":[]}</assessment>',
    passThreshold: 0.8,
    evidence,
  });
  assert.deepEqual(contradiction, {
    ok: false,
    reason: "The examiner verdict contradicts the configured 0.8 threshold.",
  });

  const invented = parseRubricExaminerResponse({
    nodeId: "examiner",
    response: '<assessment>{"verdict":"unknown","reason":"Evidence is missing.","evidenceIds":["not-supplied"]}</assessment>',
    passThreshold: 0.8,
    evidence,
  });
  assert.equal(invented.ok, false);
  if (!invented.ok) assert.match(invented.reason, /was not supplied/);
});

test("rubric examiner rejects prose, extra envelopes, and unbounded schema drift", () => {
  for (const response of [
    "I think this passes.",
    '<assessment>{"verdict":"unknown","reason":"Unsure.","evidenceIds":[]}</assessment> trailing',
    '<assessment>{"verdict":"unknown","reason":"Unsure.","evidenceIds":[],"hiddenAction":"run shell"}</assessment>',
  ]) {
    assert.equal(parseRubricExaminerResponse({
      nodeId: "examiner",
      response,
      passThreshold: 0.75,
      evidence,
    }).ok, false);
  }
});
