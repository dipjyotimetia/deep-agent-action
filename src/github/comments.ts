import type { Octokit } from "./client.js";
import type { GitHubContext, RunStatus, StopReason, TokenUsage } from "../types.js";
import type { Todo } from "langchain";
import type { StreamActivity } from "../agent/stream.js";
import { extractMemoryBlock, renderMemoryBlock, type MemoryTurn } from "./memory.js";
import { truncateBody, GITHUB_COMMENT_MAX_CHARS } from "./text.js";

const HEADER = "### 🤖 Deep Agent";
/** Hidden marker used to find this run's sticky tracking comment on re-runs. */
export const MARKER = "<!-- deep-agent:tracking -->";

const STATUS_MARKER_RE = /<!-- deep-agent:status:([a-z]+) -->/;
const STATUS_VALUES = ["working", "success", "skipped", "refused", "failed"] as const;

function checkbox(status: Todo["status"]): string {
  if (status === "completed") return "- [x]";
  if (status === "in_progress") return "- [ ] ⏳";
  return "- [ ]";
}

/** Human label per early-stop reason, used in the comment banner and job summary. */
export const STOP_LABELS: Record<StopReason, string> = {
  budget: "budget cap",
  timeout: "max runtime",
  stalled: "no-progress loop",
  cancelled: "workflow cancellation",
};

export interface TrackingState {
  status: RunStatus | "working";
  todos?: Todo[];
  instruction?: string;
  prUrl?: string;
  branch?: string;
  summary?: string;
  error?: string;
  runUrl?: string;
  tokens?: TokenUsage;
  costUsd?: number;
  /** When true, changes are gated behind human review (draft PR / proposed branch). */
  approvalPending?: boolean;
  /** Set when the run was deliberately stopped early; shows the matching banner. */
  stopReason?: StopReason;
  /** Safe detail for a stalled stop; never includes raw tool arguments. */
  stopDetail?: string;
  /** Most recent typed tool/subagent activity, shown during a working run. */
  activity?: StreamActivity;
  /** Per-thread turn history, stored as a hidden block for the next run to read. */
  memory?: MemoryTurn[];
}

/**
 * Extract the machine-readable status marker `renderTrackingBody` embeds,
 * so consumers (e.g. the live E2E harness's poller) can read the actual
 * `RunStatus` enum value instead of matching the human-readable banner text.
 */
export function parseTrackingStatus(body: string): TrackingState["status"] | undefined {
  const status = body.match(STATUS_MARKER_RE)?.[1];
  return (STATUS_VALUES as readonly string[]).includes(status ?? "")
    ? (status as TrackingState["status"])
    : undefined;
}

/** Render the single tracking-comment body from the current state. */
export function renderTrackingBody(state: TrackingState): string {
  const lines: string[] = [MARKER, `<!-- deep-agent:status:${state.status} -->`, HEADER, ""];

  switch (state.status) {
    case "working":
      lines.push("Working on it…");
      break;
    case "success":
      lines.push("✅ Done.");
      break;
    case "skipped":
      lines.push("Nothing to do.");
      break;
    case "refused":
      lines.push("⛔ Request not authorized.");
      break;
    case "failed":
      lines.push("❌ The run failed.");
      break;
  }

  if (state.todos && state.todos.length) {
    lines.push("", "**Plan**");
    for (const t of state.todos) lines.push(`${checkbox(t.status)} ${t.content}`);
  }

  if (state.summary) lines.push("", state.summary);
  if (state.approvalPending && state.prUrl) {
    lines.push(
      "",
      `**Draft pull request (awaiting approval):** ${state.prUrl}`,
      "Mark it ready / merge to apply the changes.",
    );
  } else if (state.approvalPending && state.branch) {
    lines.push(
      "",
      `**Proposed branch (awaiting approval):** \`${state.branch}\``,
      "Review and merge it into the PR branch to apply the changes.",
    );
  } else if (state.prUrl) {
    lines.push("", `**Pull request:** ${state.prUrl}`);
  } else if (state.branch) {
    lines.push("", `**Branch:** \`${state.branch}\``);
  }
  if (state.activity && state.status === "working") {
    const scope = state.activity.namespace.length
      ? `subagent:${state.activity.namespace.join("/")}`
      : "agent";
    lines.push(
      "",
      `_Latest activity (${scope}): ${state.activity.type} \`${state.activity.name}\`_`,
    );
  }
  if (state.stopReason) {
    const message =
      state.stopReason === "cancelled"
        ? "⚠️ The workflow run was cancelled — any partial changes were opened for review."
        : `⚠️ Stopped at the configured ${STOP_LABELS[state.stopReason]} — any partial changes were opened for review.`;
    lines.push("", message);
    if (state.stopReason === "stalled" && state.stopDetail) lines.push(state.stopDetail);
  }
  if (state.tokens && (state.tokens.input || state.tokens.output)) {
    const cost = state.costUsd != null ? ` (~$${state.costUsd.toFixed(4)})` : "";
    lines.push("", `_Tokens: ${state.tokens.input} in / ${state.tokens.output} out${cost}_`);
  }
  if (state.error) lines.push("", `> ${state.error}`);
  if (state.runUrl) lines.push("", `[View run](${state.runUrl})`);

  // Hidden, machine-only block: per-thread memory for the next run to read.
  if (state.memory && state.memory.length) lines.push("", renderMemoryBlock(state.memory));

  return lines.join("\n");
}

/**
 * Clamp a tracking-comment body to GitHub's limit while preserving its
 * structure: the hidden marker is the first line (safe — text is cut from the
 * end), and the trailing memory block is split off and re-appended so it is
 * never cut mid-block. An oversized block is dropped entirely (cross-run
 * memory degrades gracefully on the next run). Exported for tests.
 */
export function truncateTrackingBody(body: string): string {
  const limit = GITHUB_COMMENT_MAX_CHARS;
  if (body.length <= limit) return body;
  const { rest, block } = extractMemoryBlock(body);
  const reserved = block ? block.length + 1 : 0;
  if (!block || reserved >= limit) return truncateBody(rest, limit);
  return `${truncateBody(rest, limit - reserved)}\n${block}`;
}

/**
 * Whose comments count as this action's own. `login` is the identity behind the
 * run's token (`github-actions[bot]`, `<app-slug>[bot]`, or a PAT's user); when
 * it is unknown, only a bot-authored comment qualifies.
 */
export interface TrackingAuthor {
  login?: string;
}

/** The minimal shape of an issue comment that ownership checks read. */
export interface CommentLike {
  body?: string | null;
  user?: { login?: string | null; type?: string | null } | null;
}

/**
 * True when a comment is this action's sticky tracking comment: it carries the
 * marker AND was written by the run's own identity. The marker alone proves
 * nothing, since anyone who can comment can paste it, along with a forged
 * memory block that a later `@agent continue` would load as the agent's plan.
 */
export function isOwnTrackingComment(comment: CommentLike, author: TrackingAuthor): boolean {
  if (typeof comment.body !== "string" || !comment.body.includes(MARKER)) return false;
  return isOwnAuthor(comment.user, author);
}

/** True when a comment's user is this action's own identity (see `TrackingAuthor`). */
export function isOwnAuthor(user: CommentLike["user"], author: TrackingAuthor): boolean {
  const login = user?.login;
  if (!login) return false;
  if (author.login) return login.toLowerCase() === author.login.toLowerCase();
  return user?.type === "Bot";
}

/**
 * Find an existing sticky tracking comment on the issue/PR, written by this
 * action's own identity. Returns its id and body — the body carries the hidden
 * cross-run memory block.
 */
export async function findTrackingComment(
  octokit: Octokit,
  ctx: GitHubContext,
  author: TrackingAuthor,
): Promise<{ id: number; body: string } | undefined> {
  if (ctx.entityNumber == null) return undefined;
  try {
    const comments = await octokit.paginate(octokit.rest.issues.listComments, {
      owner: ctx.owner,
      repo: ctx.repo,
      issue_number: ctx.entityNumber,
      per_page: 100,
    });
    const found = comments.find((c) => isOwnTrackingComment(c, author));
    return found ? { id: found.id, body: found.body ?? "" } : undefined;
  } catch {
    return undefined;
  }
}

/** Add an "eyes" reaction to the triggering comment/issue (best-effort). */
export async function addEyesReaction(octokit: Octokit, ctx: GitHubContext): Promise<void> {
  const base = { owner: ctx.owner, repo: ctx.repo, content: "eyes" as const };
  try {
    if (ctx.eventName === "issue_comment" && ctx.commentId != null) {
      await octokit.rest.reactions.createForIssueComment({ ...base, comment_id: ctx.commentId });
    } else if (ctx.isPullRequestReviewComment && ctx.commentId != null) {
      await octokit.rest.reactions.createForPullRequestReviewComment({
        ...base,
        comment_id: ctx.commentId,
      });
    } else if (ctx.entityNumber != null) {
      await octokit.rest.reactions.createForIssue({ ...base, issue_number: ctx.entityNumber });
    }
  } catch {
    // Reactions are advisory; never fail the run over them.
  }
}

/** Create the tracking comment on the issue/PR and return its id. */
export async function createTrackingComment(
  octokit: Octokit,
  ctx: GitHubContext,
  body: string,
): Promise<number | undefined> {
  if (ctx.entityNumber == null) return undefined;
  const res = await octokit.rest.issues.createComment({
    owner: ctx.owner,
    repo: ctx.repo,
    issue_number: ctx.entityNumber,
    body: truncateTrackingBody(body),
  });
  return res.data.id;
}

/** Update the tracking comment in place. */
export async function updateTrackingComment(
  octokit: Octokit,
  ctx: GitHubContext,
  commentId: number,
  body: string,
): Promise<void> {
  await octokit.rest.issues.updateComment({
    owner: ctx.owner,
    repo: ctx.repo,
    comment_id: commentId,
    body: truncateTrackingBody(body),
  });
}
