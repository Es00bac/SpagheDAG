import assert from "node:assert/strict";
import test from "node:test";
import {
  controlValueFrameStack,
  isControlValueFrameStackVisible,
  type ControlValueFrameIdentity,
} from "./controlValueScope.js";

function frame(
  loopId: string,
  activationId: string,
  iteration: number,
  iterationId = `${activationId}:${iteration}`,
): ControlValueFrameIdentity {
  return { loopId, activationId, iteration, iterationId };
}

test("control value frame visibility is an exact identity-prefix relation", () => {
  const outer = frame("outer", "outer-a", 1);
  const inner = frame("inner", "inner-a", 1);
  const current = [outer, inner];

  assert.equal(isControlValueFrameStackVisible([], []), true);
  assert.equal(isControlValueFrameStackVisible([], current), true, "root values remain visible in descendants");
  assert.equal(isControlValueFrameStackVisible([outer], current), true, "outer values remain visible in inner descendants");
  assert.equal(isControlValueFrameStackVisible(current, current), true);

  assert.equal(isControlValueFrameStackVisible(current, [outer]), false, "an exited inner value cannot escape to its ancestor");
  assert.equal(isControlValueFrameStackVisible([frame("outer", "outer-a", 2)], current), false, "a prior iteration is stale");
  assert.equal(isControlValueFrameStackVisible([frame("outer", "outer-a", 1, "different")], current), false, "iteration identity is exact");
  assert.equal(isControlValueFrameStackVisible([frame("outer", "outer-b", 1)], current), false, "a sibling activation is hidden");
  assert.equal(isControlValueFrameStackVisible([frame("sibling", "outer-a", 1)], current), false, "lexical loop identity is exact");
  assert.equal(isControlValueFrameStackVisible([outer, frame("inner", "inner-b", 1)], current), false, "an inner sibling is hidden");
});

test("control value frame snapshots copy only immutable frame identity", () => {
  const source = [{
    loopId: "loop",
    activationId: "activation",
    entryId: "entry",
    iteration: 3,
    iterationId: "iteration",
    enteredAt: 10,
    maxIterations: 5,
    currentInputs: ["input"],
  }];
  const snapshot = controlValueFrameStack(source);
  assert.deepEqual(snapshot, [{
    loopId: "loop",
    activationId: "activation",
    iteration: 3,
    iterationId: "iteration",
  }]);
  source[0]!.iteration = 4;
  assert.equal(snapshot[0]!.iteration, 3, "the producer scope is frozen at write time");
});
