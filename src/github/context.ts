import type {
  Issue,
  IssueComment,
  IssuesAssignedEvent,
  IssuesLabeledEvent,
  Label,
  PullRequest,
  PullRequestReviewComment,
  WorkflowRun,
} from "@octokit/webhooks-types";
import type { context } from "@actions/github";
import type {
  GitHubContext,
  ParsedEventName,
  ReviewCommentLocation,
  SupportedEventName,
} from "../types.js";

/** The webhook event payload, as typed by @actions/github's context. */
type WebhookPayload = (typeof context)["payload"];

/** Every supported event, so adding one to `SupportedEventName` fails here until it is listed. */
const SUPPORTED_EVENTS = {
  issue_comment: true,
  pull_request_review_comment: true,
  pull_request_review: true,
  issues: true,
  pull_request: true,
  workflow_dispatch: true,
  schedule: true,
  workflow_run: true,
} as const satisfies Record<SupportedEventName, true>;

/** Narrow a webhook name. Anything else becomes `other` before routing. */
export function parseEventName(name: string): ParsedEventName {
  if (Object.hasOwn(SUPPORTED_EVENTS, name)) return name as SupportedEventName;
  return "other";
}

/** The `changes` object GitHub sends with an `edited` action. */
interface EditChanges {
  body?: { from?: string };
  title?: { from?: string };
}

/** Minimal shape of the @actions/github context we consume. Kept narrow for testability. */
export interface RawContext {
  eventName: string;
  actor: string;
  repo: { owner: string; repo: string };
  payload: WebhookPayload;
}

/**
 * Normalize the raw GitHub Actions context + webhook payload into our typed view.
 * Pure function — pass a RawContext so it can be unit-tested without the runner.
 */
export function parseContext(raw: RawContext): GitHubContext {
  const { eventName, payload } = raw;
  const eventAction: string | undefined = payload.action;

  // @actions/github types the payload loosely (`[key: string]: any`); narrow the
  // slices we read to the official @octokit/webhooks-types shapes.
  const issue = payload.issue as Issue | undefined;
  const pr = payload.pull_request as PullRequest | undefined;
  const comment = payload.comment as IssueComment | PullRequestReviewComment | undefined;
  const review = (payload as { review?: { body?: string | null } }).review;

  // Is this event attached to a pull request?
  const isPR =
    Boolean(pr) ||
    Boolean(issue?.pull_request) ||
    eventName === "pull_request_review_comment" ||
    eventName === "pull_request_review";

  const entityNumber: number | undefined = pr?.number ?? issue?.number;

  // Body that may carry the trigger phrase, by event.
  let triggerText: string | undefined;
  if (comment?.body) triggerText = comment.body;
  else if (eventName === "pull_request_review") triggerText = review?.body ?? undefined;
  else if (eventName === "issues")
    triggerText = [issue?.title, issue?.body].filter(Boolean).join("\n\n");
  else if (eventName === "pull_request")
    triggerText = [pr?.title, pr?.body].filter(Boolean).join("\n\n");

  const isPullRequestReviewComment = eventName === "pull_request_review_comment";

  // An edit re-delivers the whole text. Rebuild what it said before, so only an
  // edit that adds the trigger phrase can start a run. With no `changes` the
  // text is treated as unchanged.
  let previousTriggerText: string | undefined;
  if (eventAction === "edited") {
    const changes = (payload as { changes?: EditChanges }).changes;
    if (comment) previousTriggerText = changes?.body?.from ?? comment.body ?? undefined;
    else if (eventName === "pull_request_review")
      previousTriggerText = changes?.body?.from ?? review?.body ?? undefined;
    else if (eventName === "issues" || eventName === "pull_request") {
      const entity = eventName === "issues" ? issue : pr;
      previousTriggerText = [
        changes?.title?.from ?? entity?.title,
        changes?.body?.from ?? entity?.body,
      ]
        .filter(Boolean)
        .join("\n\n");
    }
  }

  const labels: string[] = (issue?.labels ?? pr?.labels ?? [])
    .map((l: Label) => l.name)
    .filter(Boolean);

  // The specific label/assignee this event just added, not just any label/assignee
  // currently on the issue (which `labels` above already captures).
  const eventLabel: string | undefined =
    eventAction === "labeled"
      ? (payload as Partial<Pick<IssuesLabeledEvent, "label">>).label?.name
      : undefined;
  const eventAssignee: string | undefined =
    eventAction === "assigned"
      ? (payload as Partial<Pick<IssuesAssignedEvent, "assignee">>).assignee?.login
      : undefined;

  // workflow_run: prefer the observed run's actor and associate the first PR.
  let actor = raw.actor;
  let workflowRunConclusion: string | undefined;
  let resolvedEntityNumber = entityNumber;
  let resolvedIsPR = isPR;
  let prHeadRef = pr?.head?.ref;
  let prHeadRepoFullName = pr?.head?.repo?.full_name;
  let prBaseRepoFullName = pr?.base?.repo?.full_name;
  if (eventName === "workflow_run") {
    // @actions/github does not type workflow_run; use the official webhook shape,
    // still optional-chained so a malformed payload degrades instead of throwing.
    const run = (payload as { workflow_run?: WorkflowRun }).workflow_run;
    workflowRunConclusion = run?.conclusion ?? undefined;
    if (typeof run?.actor?.login === "string" && run.actor.login) actor = run.actor.login;
    const prs = Array.isArray(run?.pull_requests) ? run.pull_requests : [];
    const firstPr = prs.find((p) => typeof p?.number === "number");
    if (firstPr?.number != null) {
      resolvedEntityNumber = firstPr.number;
      resolvedIsPR = true;
      prHeadRef = firstPr.head?.ref ?? run?.head_branch ?? prHeadRef;
      // A workflow_run PR's `repo` is a RepoRef (id/url/name, no full_name), so
      // fork detection reads the run's own head and base repositories.
      prHeadRepoFullName = run?.head_repository?.full_name ?? undefined;
      prBaseRepoFullName = run?.repository?.full_name ?? undefined;
    } else if (run?.head_branch) {
      prHeadRef = run.head_branch;
      prHeadRepoFullName = run.head_repository?.full_name ?? undefined;
      prBaseRepoFullName = run.repository?.full_name ?? undefined;
    }
  }

  return {
    eventName: parseEventName(eventName),
    eventAction,
    owner: raw.repo.owner,
    repo: raw.repo.repo,
    actor,
    entityNumber: resolvedEntityNumber,
    isPR: resolvedIsPR,
    triggerText,
    ...(previousTriggerText !== undefined ? { previousTriggerText } : {}),
    ...(isPullRequestReviewComment && comment ? reviewLocation(comment) : {}),
    commentId: comment?.id,
    isPullRequestReviewComment,
    // Optional-chain throughout so a malformed payload degrades instead of
    // throwing (head.repo is also null for a fork from a deleted repo).
    prHeadRepoFullName,
    prBaseRepoFullName,
    prHeadRef,
    ...(pr?.base?.ref && eventName !== "workflow_run" ? { prBaseRef: pr.base.ref } : {}),
    labels,
    eventLabel,
    eventAssignee,
    workflowRunConclusion,
    payload,
  };
}

/** The diff position of an inline review comment, when the payload has one. */
function reviewLocation(comment: IssueComment | PullRequestReviewComment): {
  reviewCommentLocation?: ReviewCommentLocation;
} {
  const c = comment as Partial<PullRequestReviewComment>;
  if (typeof c.path !== "string" || !c.path) return {};
  const line = c.line ?? c.original_line ?? undefined;
  const startLine = c.start_line ?? c.original_start_line ?? undefined;
  return {
    reviewCommentLocation: {
      path: c.path,
      ...(typeof line === "number" ? { line } : {}),
      ...(typeof startLine === "number" && startLine !== line ? { startLine } : {}),
      ...(typeof c.diff_hunk === "string" && c.diff_hunk ? { diffHunk: c.diff_hunk } : {}),
    },
  };
}
