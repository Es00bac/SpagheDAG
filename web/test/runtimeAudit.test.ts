import assert from "node:assert/strict";
import test from "node:test";
import { canRecoverTask, checkpointCoverage, recoveryPresentation } from "../src/components/RuntimeAudit";
import type { ExecutionCheckpointRecord, RuntimeAuditRecord } from "../src/types";

test("runtime recovery wording never presents an uncertain effect as safe", () => {
  const uncertain = recoveryPresentation("needs_operator", "unsettled_effects");
  assert.equal(uncertain.tone, "danger");
  assert.match(uncertain.detail, /will not be repeated automatically/i);
  assert.doesNotMatch(uncertain.title, /^recover$/i);

  const unavailable = recoveryPresentation("unavailable", "checkpoint_unavailable");
  assert.equal(unavailable.tone, "warning");
  assert.match(unavailable.detail, /exact scheduler frontier/i);
});

test("recovery is actionable only for an interrupted task with the exact verified checkpoint", () => {
  const checkpoint = {
    checkpointId: "checkpoint:7",
    restorable: true,
  } as ExecutionCheckpointRecord;
  const audit = {
    checkpoints: [checkpoint],
    recovery: {
      taskId: "task:1",
      generation: 2,
      state: "recoverable",
      reason: "verified_frontier",
      checkpointId: checkpoint.checkpointId,
      frontier: {
        taskId: "task:1",
        generation: 2,
        ordinal: 2,
        nodeId: "merge",
        status: "running",
        inputs: [],
      },
    },
  } as RuntimeAuditRecord;
  assert.equal(canRecoverTask(audit, "interrupted"), true);
  assert.equal(canRecoverTask(audit, "running"), false);
  assert.equal(canRecoverTask({ ...audit, checkpoints: [{ ...checkpoint, restorable: false }] }, "interrupted"), false);
  assert.equal(canRecoverTask({ ...audit, recovery: { ...audit.recovery!, state: "needs_operator" } }, "interrupted"), false);
});

test("checkpoint coverage separates observed evidence from restore prerequisites", () => {
  const checkpoint = {
    coverage: {
      eventSequence: true,
      graphHash: true,
      durableWorklist: false,
      branchJoinState: false,
    },
  } as ExecutionCheckpointRecord;
  assert.deepEqual(checkpointCoverage(checkpoint), {
    captured: ["eventSequence", "graphHash"],
    missing: ["branchJoinState", "durableWorklist"],
  });
});
