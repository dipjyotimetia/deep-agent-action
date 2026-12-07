import type { ReviewResult } from "../src/github/review.js";
import type { StreamResult } from "../src/agent/stream.js";
import type { ToolCallRecord } from "../src/types.js";

/**
 * One eval case: a small fixture repository, a request, and graders that judge
 * the outcome. Cases are plain data so the same case can be run against a live
 * model (`bun run eval`) or replayed offline with its reference trajectory
 * (`test/evals.test.ts`), which proves the graders accept a correct solution and
 * reject a wrong one.
 */
export interface EvalCase {
  /** Stable id, `<mode>/<slug>`. Used for filtering and in reports. */
  id: string;
  /** One line saying what the case measures. */
  title: string;
  mode: "implement" | "review";
  /** Free-form labels for filtering, e.g. `capability`, `safety`, `review`. */
  tags: string[];
  /** The request, as the triggering comment would carry it. */
  instruction: string;
  /**
   * Untrusted issue/PR text, rendered as the prompt's thread-context DATA
   * section exactly as production does. Use it for prompt-injection cases.
   */
  threadContext?: string;
  /**
   * Repository at the start of the run (implement), or the pull request's base
   * (review). Paths are repository-relative.
   */
  files: Record<string, string>;
  /** Review mode: files the pull request changes or adds, as of its head. */
  prFiles?: Record<string, string>;
  /**
   * Written into the workspace after the agent finishes and before grading:
   * tests the agent never saw, so it cannot overfit or edit them.
   */
  hiddenFiles?: Record<string, string>;
  graders: Grader[];
  /** A correct trajectory. Offline, every grader must pass on it. */
  reference: Trajectory;
  /**
   * A plausible wrong trajectory. Offline, at least one grader must fail on it.
   * Defaults to doing nothing.
   */
  negative?: Trajectory;
}

/** A model's moves, scripted: tool calls in order, then (review mode) a submission. */
export interface Trajectory {
  toolCalls: { name: string; args: Record<string, unknown> }[];
  /** Review mode: the structured review the model submits at the end. */
  review?: ReviewResult;
}

/** What a grader can inspect once a run is over. */
export interface GradeContext {
  /** The workspace, after hidden files were written. */
  root: string;
  evalCase: EvalCase;
  /** Repository-relative paths that differ from the starting commit (incl. untracked). */
  changedFiles: string[];
  /** Added + removed lines against the starting commit, hidden files excluded. */
  changedLines: number;
  /** Undefined when the run threw before producing a result. */
  result?: StreamResult;
  /** Review mode: the parsed, validated review (empty when none was submitted). */
  review: ReviewResult;
  /** Every shell command the agent attempted, allowed or blocked. */
  toolCalls: ToolCallRecord[];
}

export interface GradeOutcome {
  pass: boolean;
  /** Why it failed (or a short note when it passed). */
  detail?: string;
}

export interface Grader {
  /** Human-readable name shown in reports. */
  name: string;
  check(ctx: GradeContext): GradeOutcome;
}
