import type { Octokit } from "./github/client.js";
import { isForkWorkflowRun } from "./github/ciFailure.js";
import { forkRunAllowed } from "./github/fork.js";
import { checkActorIsHuman } from "./github/validation/actor.js";
import { checkActorPermission } from "./github/validation/permissions.js";
import type { Config, GitHubContext } from "./types.js";

/** The outcome of authorizing a triggered run, before any agent work. */
export type GateDecision =
  | {
      kind: "allow";
      /** Landing must go through the approval gate, whatever the workflow set. */
      forceApproval: boolean;
      /** Set when an automation actor was let through, for a log warning. */
      note?: string;
    }
  /** Post a refusal on the thread. */
  | { kind: "refuse"; reason: string }
  /** Exit quietly: a bot actor, so commenting could start a loop. */
  | { kind: "ignore"; reason: string };

/**
 * Decide whether a triggered run may proceed, in this order: a fork workflow_run
 * head is refused; a fork PR needs its allow label; then the actor must be a
 * human with an allowed permission. Bots are ignored silently, except trusted
 * automation (same-repo workflow_run, or allow_automation_actors), whose landing
 * is forced behind approval. A triage handoff skips the actor checks: triage ran
 * the same ones for this actor moments earlier.
 *
 * Runs before anything reads outside data (CI logs, thread comments) on the
 * run's behalf.
 */
export async function authorizeRun(params: {
  octokit: Octokit;
  ctx: GitHubContext;
  config: Config;
  triageHandoff: boolean;
}): Promise<GateDecision> {
  const { octokit, ctx, config } = params;
  const sameRepoWorkflowRun = ctx.eventName === "workflow_run" && !isForkWorkflowRun(ctx);
  if (ctx.eventName === "workflow_run" && !sameRepoWorkflowRun) {
    return {
      kind: "refuse",
      reason: "Refusing workflow_run automation for a fork head (untrusted code/logs).",
    };
  }

  const fork = forkRunAllowed(ctx, config.forkAllowLabel);
  if (!fork.allowed) return { kind: "refuse", reason: fork.reason };

  // workflow_run CI-fix always lands behind approval.
  let forceApproval = ctx.eventName === "workflow_run";
  if (params.triageHandoff) return { kind: "allow", forceApproval };

  const automationActorAllowed = config.allowAutomationActors || sameRepoWorkflowRun;
  const [human, perm] = await Promise.all([
    checkActorIsHuman(octokit, ctx.actor),
    automationActorAllowed
      ? Promise.resolve({ ok: true as const, reason: undefined })
      : checkActorPermission(octokit, {
          owner: ctx.owner,
          repo: ctx.repo,
          username: ctx.actor,
          allowed: config.allowedPermissions,
        }),
  ]);
  let note: string | undefined;
  if (!human.ok) {
    if (!automationActorAllowed) {
      return { kind: "ignore", reason: human.reason ?? "non-human actor" };
    }
    note = `Allowing non-human actor ${ctx.actor} for ${ctx.eventName} automation; landing stays approval-gated.`;
    forceApproval = true;
  }
  if (!perm.ok) return { kind: "refuse", reason: perm.reason ?? "Request not authorized." };
  return { kind: "allow", forceApproval, ...(note ? { note } : {}) };
}
