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
/** Comment actions that can carry a new instruction; `deleted` never does. */
const MENTIONABLE_COMMENT_ACTIONS = new Set(["created", "edited"]);

/**
 * True when the event's text mentions the trigger phrase and, for an edit, the
 * phrase was not already there. Re-saving a comment or issue that mentioned the
 * agent must not start another run.
 */
export function mentionsTrigger(ctx: GitHubContext, triggerPhrase: string): boolean {
  if (!checkContainsTrigger(ctx.triggerText, triggerPhrase)) return false;
  if (ctx.eventAction !== "edited") return true;
  return !checkContainsTrigger(ctx.previousTriggerText, triggerPhrase);
}

/** An edit asked for after "review …", which read-only review mode can't do. */
const EDIT_AFTER_REVIEW =
  /\b(?:and|then|&)\s+(?:also\s+)?(?:fix|update|change|edit|apply|add|remove|delete|rename|refactor|rewrite|implement|correct)\b/i;

/**
 * True when the instruction asks for a code review (e.g. "review this PR").
 * "review X and fix Y" asks for changes, so it runs the implement agent; only
 * the exact "review and fix" form is the review-and-apply-suggestions mode.
 */
export function isReviewRequest(instruction: string): boolean {
  if (!/^\s*review\b/i.test(instruction)) return false;
  if (isReviewAndFixRequest(instruction)) return true;
  return !EDIT_AFTER_REVIEW.test(instruction);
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
    case "pull_request_review":
      if (ctx.eventAction !== "submitted" && ctx.eventAction !== "edited") return "noop";
      return mentionsTrigger(ctx, opts.triggerPhrase) ? "agent" : "noop";

    case "issue_comment":
    case "pull_request_review_comment":
      if (!MENTIONABLE_COMMENT_ACTIONS.has(ctx.eventAction ?? "created")) return "noop";
      return mentionsTrigger(ctx, opts.triggerPhrase) ? "agent" : "noop";

    case "issues":
      switch (ctx.eventAction) {
        // A label or assignee is a trigger only when it is the configured one;
        // the issue body mentioning the agent was already acted on when it was written.
        case "labeled":
          return opts.autoRunLabel && ctx.eventLabel === opts.autoRunLabel ? "agent" : "noop";
        case "assigned":
          return opts.autoRunAssignee && ctx.eventAssignee === opts.autoRunAssignee
            ? "agent"
            : "noop";
        case "opened":
        case "reopened":
        case "edited":
          return mentionsTrigger(ctx, opts.triggerPhrase) ? "agent" : "noop";
        default:
          return "noop";
      }

    case "pull_request": {
      const action = ctx.eventAction ?? "";
      if (opts.autoReviewOn?.includes(action)) return "agent";
      if (!MENTIONABLE_PR_ACTIONS.has(action)) return "noop";
      return mentionsTrigger(ctx, opts.triggerPhrase) ? "agent" : "noop";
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
