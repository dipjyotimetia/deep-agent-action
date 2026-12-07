import type {
  Issue,
  IssueComment,
  Label,
  PullRequest,
  PullRequestReviewComment,
} from "@octokit/webhooks-types";
import type { context } from "@actions/github";
import type { GitHubContext } from "../types.js";

/** The webhook event payload, as typed by @actions/github's context. */
type WebhookPayload = (typeof context)["payload"];

/** Narrow slice of `workflow_run` we read from the Actions payload. */
interface WorkflowRunSlice {
  conclusion?: string | null;
  actor?: { login?: string | null };
  head_branch?: string | null;
  head_repository?: { full_name?: string | null } | null;
  repository?: { full_name?: string | null } | null;
  pull_requests?: Array<{
    number?: number;
    head?: { ref?: string; repo?: { full_name?: string | null } | null } | null;
    base?: { repo?: { full_name?: string | null } | null } | null;
  }> | null;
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

  // Is this event attached to a pull request?
  const isPR =
    Boolean(pr) || Boolean(issue?.pull_request) || eventName === "pull_request_review_comment";

  const entityNumber: number | undefined = pr?.number ?? issue?.number;

  // Body that may carry the trigger phrase, by event.
  let triggerText: string | undefined;
  if (comment?.body) triggerText = comment.body;
  else if (eventName === "issues")
    triggerText = [issue?.title, issue?.body].filter(Boolean).join("\n\n");
  else if (eventName === "pull_request")
    triggerText = [pr?.title, pr?.body].filter(Boolean).join("\n\n");

  const isPullRequestReviewComment = eventName === "pull_request_review_comment";

  const labels: string[] = (issue?.labels ?? pr?.labels ?? [])
    .map((l: Label) => l.name)
    .filter(Boolean);

  // The specific label/assignee this event just added, not just any label/assignee
  // currently on the issue (which `labels` above already captures).
  const eventLabel: string | undefined =
    eventAction === "labeled" ? (payload as { label?: Label }).label?.name : undefined;
  const eventAssignee: string | undefined =
    eventAction === "assigned"
      ? (payload as { assignee?: { login?: string } }).assignee?.login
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
    // @actions/github does not ship a typed workflow_run payload; narrow locally.
    const run = (payload as { workflow_run?: WorkflowRunSlice }).workflow_run;
    workflowRunConclusion = run?.conclusion ?? undefined;
    if (typeof run?.actor?.login === "string" && run.actor.login) actor = run.actor.login;
    const prs = Array.isArray(run?.pull_requests) ? run.pull_requests : [];
    const firstPr = prs.find((p) => typeof p?.number === "number");
    if (firstPr?.number != null) {
      resolvedEntityNumber = firstPr.number;
      resolvedIsPR = true;
      prHeadRef = firstPr.head?.ref ?? run?.head_branch ?? prHeadRef;
      prHeadRepoFullName =
        firstPr.head?.repo?.full_name ?? run?.head_repository?.full_name ?? undefined;
      prBaseRepoFullName = firstPr.base?.repo?.full_name ?? run?.repository?.full_name ?? undefined;
    } else if (run?.head_branch) {
      prHeadRef = run.head_branch;
      prHeadRepoFullName = run.head_repository?.full_name ?? undefined;
      prBaseRepoFullName = run.repository?.full_name ?? undefined;
    }
  }

  return {
    eventName,
    eventAction,
    owner: raw.repo.owner,
    repo: raw.repo.repo,
    actor,
    entityNumber: resolvedEntityNumber,
    isPR: resolvedIsPR,
    triggerText,
    commentId: comment?.id,
    isPullRequestReviewComment,
    // Optional-chain throughout so a malformed payload degrades instead of
    // throwing (head.repo is also null for a fork from a deleted repo).
    prHeadRepoFullName,
    prBaseRepoFullName,
    prHeadRef,
    labels,
    eventLabel,
    eventAssignee,
    workflowRunConclusion,
    payload,
  };
}
