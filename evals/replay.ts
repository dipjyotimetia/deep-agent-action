import { ScriptedModel, toolCall, type ScriptStep } from "../test/scriptedModel.js";
import type { EvalCase, Trajectory } from "./types.js";

/**
 * Replay a case's scripted trajectory instead of calling a model. The offline
 * test suite uses it to check the graders, and `--replay` uses it to exercise
 * the runner, reports and the promptfoo integration with no key or network.
 */

export const REPLAY_KINDS = ["reference", "negative"] as const;
export type ReplayKind = (typeof REPLAY_KINDS)[number];

export function isReplayKind(value: unknown): value is ReplayKind {
  return (REPLAY_KINDS as readonly unknown[]).includes(value);
}

/** The model turns that play a trajectory back, ending with a review submission if it has one. */
export function trajectoryScript(t: Trajectory): ScriptStep[] {
  const steps: ScriptStep[] = t.toolCalls.map(
    (call, i) => () => toolCall(call.name, call.args, `call${i}`),
  );
  if (t.review) {
    const review = t.review;
    steps.push((tools) => {
      // The harness binds the structured-response tool under a generated `extract…` name.
      const name = tools.find((n) => n.startsWith("extract"));
      if (!name) throw new Error(`No structured-response tool in: ${tools.join(", ")}`);
      return toolCall(name, review as unknown as Record<string, unknown>, "submit");
    });
  }
  return steps;
}

export function replayModel(c: EvalCase, kind: ReplayKind): ScriptedModel {
  const trajectory = kind === "reference" ? c.reference : (c.negative ?? { toolCalls: [] });
  return new ScriptedModel(trajectoryScript(trajectory));
}
