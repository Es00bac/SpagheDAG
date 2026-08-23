import type { StructuredSchedulerLoopFrame } from "./runtimeJournal.js";

/**
 * The identity-bearing portion of a structured loop frame. Control-stage
 * values are intentionally scoped to the exact activation and iteration in
 * which they were produced, not merely to a lexical loop id.
 */
export interface ControlValueFrameIdentity {
  loopId: string;
  activationId: string;
  iteration: number;
  iterationId: string;
}

export function controlValueFrameStack(
  frames: readonly Pick<
    StructuredSchedulerLoopFrame,
    "loopId" | "activationId" | "iteration" | "iterationId"
  >[],
): ControlValueFrameIdentity[] {
  return frames.map((frame) => ({
    loopId: frame.loopId,
    activationId: frame.activationId,
    iteration: frame.iteration,
    iterationId: frame.iterationId,
  }));
}

/**
 * A producer is visible only while its complete active frame stack remains an
 * exact prefix of the consumer's stack. The empty root stack is visible in
 * every descendant. This permits root/ancestor values without allowing stale
 * iterations, sibling activations, or values from an exited inner loop.
 */
export function isControlValueFrameStackVisible(
  producer: readonly ControlValueFrameIdentity[],
  current: readonly ControlValueFrameIdentity[],
): boolean {
  if (producer.length > current.length) return false;
  return producer.every((frame, index) => {
    const active = current[index];
    return active !== undefined
      && frame.loopId === active.loopId
      && frame.activationId === active.activationId
      && frame.iteration === active.iteration
      && frame.iterationId === active.iterationId;
  });
}
