import type { GitHubContext, Mode } from "../types.js";
import { checkContainsTrigger } from "../github/validation/trigger.js";

/** Inputs that decide whether an event wakes the agent. */
export interface DetectModeOptions {
  triggerPhrase: string;
  prompt?: string;
  /** Ready-made task preset id; with schedule/dispatch/workflow_run it can replace a prompt. */
  task?: string;
  /** Label that bypasses the trigger-phrase check when just added to an issue. */
  autoRunLabel?: string;
  /** Assignee that bypasses the trigger-phrase check when just assigned to an issue. */
  autoRunAssignee?: string;
  /**
   * Bare `pull_request` actions that auto-trigger without a mention
   * (refined to review mode by the caller).
   */
  autoReviewOn?: string[];
}

/** PR actions that could carry a mention-triggered instruction. */
const MENTIONABLE_PR_ACTIONS = new Set(["opened", "reopened", "ready_for_review", "edited"]);
const MENTIONABLE_ISSUE_ACTIONS = new Set(["opened", "reopened", "edited", "assigned", "labeled"]);

/** True when the instruction asks for a code review (e.g. "review this PR"). */
export function isReviewRequest(instruction: string): boolean {
  return /^\s*review\b/i.test(instruction);
}

/**
 * True when the instruction asks the review to also apply its own suggested
 * fixes (e.g. "review and fix this PR"). Implies `isReviewRequest` — every
 * match here also starts with "review".
 */
export function isReviewAndFixRequest(instruction: string): boolean {
  return /^\s*review\s+(and|&)\s+fix\b/i.test(instruction);
}

/**
 * True when the instruction explicitly asks to resume a previously incomplete
 * plan (e.g. "continue" / "resume"). Deliberately opt-in — an unrelated
 * follow-up mention on the same thread should not silently reopen an old plan.
 */
export function isResumeRequest(instruction: string): boolean {
  return /^\s*(continue|resume)\b/i.test(instruction);
}

/**
 * Decide whether this event should trigger the agent or be a no-op. The
 * agent-vs-review distinction is refined by the caller from the resolved
 * instruction (see isReviewRequest), since review only applies on PRs.
 *
 * Review behaviour on bare `pull_request` events (no mention) is deferred, so
 * those resolve to "noop".
 */
export function detectMode(ctx: GitHubContext, opts: DetectModeOptions): Mode {
  const hasPrompt = Boolean(opts.prompt && opts.prompt.trim());
  const hasTask = Boolean(opts.task && opts.task.trim());

  // Explicit prompt/task always runs the agent on dispatch-style events, and
  // also unlocks schedule / workflow_run automation below.
  if (hasPrompt && ctx.eventName !== "workflow_run") return "agent";

  switch (ctx.eventName) {
    case "issue_comment":
    case "pull_request_review_comment":
      return checkContainsTrigger(ctx.triggerText, opts.triggerPhrase) ? "agent" : "noop";

    case "issues":
      if (!MENTIONABLE_ISSUE_ACTIONS.has(ctx.eventAction ?? "")) return "noop";
      if (opts.autoRunLabel && ctx.eventLabel === opts.autoRunLabel) return "agent";
      if (opts.autoRunAssignee && ctx.eventAssignee === opts.autoRunAssignee) return "agent";
      return checkContainsTrigger(ctx.triggerText, opts.triggerPhrase) ? "agent" : "noop";

    case "pull_request": {
      const action = ctx.eventAction ?? "";
      if (opts.autoReviewOn?.includes(action)) return "agent";
      if (!MENTIONABLE_PR_ACTIONS.has(action)) return "noop";
      return checkContainsTrigger(ctx.triggerText, opts.triggerPhrase) ? "agent" : "noop";
    }

    case "schedule":
    case "workflow_dispatch":
      // A task preset alone is enough for unattended/manual automation.
      return hasPrompt || hasTask ? "agent" : "noop";

    case "workflow_run":
      // Only react to completed failures, and only when the workflow opted into
      // automation with an explicit prompt or task (typically task=fix-ci).
      if (ctx.eventAction !== "completed") return "noop";
      if (ctx.workflowRunConclusion !== "failure" && ctx.workflowRunConclusion !== "timed_out") {
        return "noop";
      }
      return hasPrompt || hasTask ? "agent" : "noop";

    case "other":
      return "noop";
  }
}
