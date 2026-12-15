import * as core from "@actions/core";
import { context } from "@actions/github";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig, normalizeModel, resolveProviderApiKey } from "./config.js";
import { loadRepoConfig } from "./config/repoConfig.js";
import { parseContext } from "./github/context.js";
import { detectMode, isReviewRequest, isReviewAndFixRequest } from "./modes/detector.js";
import { finalizeTriageRun, runTriageCheck, type TriageHandoff } from "./modes/triage.js";
import { resolveToken, resolveTokenLogin } from "./github/auth.js";
import { buildCiFixInstruction, isForkWorkflowRun, loadCiFailureInfo } from "./github/ciFailure.js";
import { makeOctokit, githubServerUrl, type Octokit } from "./github/client.js";
import { forkRunAllowed } from "./github/fork.js";
import { checkActorPermission } from "./github/validation/permissions.js";
import { checkActorIsHuman } from "./github/validation/actor.js";
import { checkContainsTrigger, extractInstruction } from "./github/validation/trigger.js";
import {
  addEyesReaction,
  createTrackingComment,
  findTrackingComment,
  updateTrackingComment,
  renderTrackingBody,
  type TrackingAuthor,
  type TrackingState,
} from "./github/comments.js";
import { fetchThread, type ThreadInfo } from "./github/thread.js";
import { parseMemory, type MemoryTurn } from "./github/memory.js";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { createModel, requireProviderId } from "./agent/model.js";
import { loadMcpTools, type McpHandle } from "./agent/mcp.js";
import { prepareDockerImage } from "./agent/shellExec.js";
import { buildRunBranchSuffix, deleteProposedBranches } from "./github/ops.js";
import { runImplement } from "./flows/implement.js";
import { assertShellIsolation } from "./flows/shared.js";
import { runReview } from "./flows/review.js";
import { smokeCheck } from "./smoke.js";
import { listenForCancellation } from "./cancellation.js";
import { buildFailureRecord, emitOutputs } from "./outputs.js";
import type { GitHubContext, Mode, RunRecord } from "./types.js";

function runUrl(ctx: GitHubContext): string {
  return `${githubServerUrl()}/${ctx.owner}/${ctx.repo}/actions/runs/${process.env.GITHUB_RUN_ID ?? ""}`;
}

/** When the event is a PR comment, the payload lacks head/base repo info; fetch it. */
async function resolvePrRefs(octokit: Octokit, ctx: GitHubContext): Promise<void> {
  if (!ctx.isPR || ctx.entityNumber == null || ctx.prHeadRepoFullName) return;
  try {
    const { data: pr } = await octokit.rest.pulls.get({
      owner: ctx.owner,
      repo: ctx.repo,
      pull_number: ctx.entityNumber,
    });
    ctx.prHeadRepoFullName = pr.head.repo?.full_name ?? undefined;
    ctx.prBaseRepoFullName = pr.base.repo?.full_name ?? undefined;
    ctx.prHeadRef = pr.head.ref;
    ctx.prBaseRef = pr.base.ref;
  } catch {
    // Leave fork status undetermined; fork gating treats PRs as untrusted then.
  }
}

/** Reuse the existing sticky tracking comment if present, else create one. */
async function getOrCreateComment(
  octokit: Octokit,
  ctx: GitHubContext,
  author: TrackingAuthor,
  body: string,
): Promise<number | undefined> {
  const existing = await findTrackingComment(octokit, ctx, author);
  return upsertComment(octokit, ctx, existing?.id, body);
}

/** Update the tracking comment by id when known, else create it. */
async function upsertComment(
  octokit: Octokit,
  ctx: GitHubContext,
  existingId: number | undefined,
  body: string,
): Promise<number | undefined> {
  if (existingId != null) {
    await updateTrackingComment(octokit, ctx, existingId, body);
    return existingId;
  }
  return createTrackingComment(octokit, ctx, body);
}

async function run(): Promise<void> {
  if (process.env.DEEP_AGENT_SMOKE === "1") {
    await smokeCheck();
    return;
  }
  const cancelSignal = listenForCancellation();

  const ctx = parseContext({
    eventName: context.eventName,
    actor: context.actor,
    repo: context.repo,
    payload: context.payload,
  });
  const rootDir = process.env.GITHUB_WORKSPACE || process.cwd();

  // Load optional repository guidance; execution policy stays workflow-owned.
  const repoConfig = loadRepoConfig(rootDir);
  let config = loadConfig();

  const record: RunRecord = {
    status: "skipped",
    mode: "noop",
    model: config.model,
    task: config.task?.id,
    plan: [],
    toolCalls: [],
    filesChanged: [],
  };

  // P0-1: route the event.
  core.startGroup("Route event");
  const modeDetected = detectMode(ctx, {
    triggerPhrase: config.triggerPhrase,
    prompt: config.prompt,
    task: config.task?.id,
    autoRunLabel: config.autoRunLabel,
    autoRunAssignee: config.autoRunAssignee,
    autoReviewOn: config.autoReviewOn,
  });
  core.debug(
    `event=${ctx.eventName} action=${ctx.eventAction ?? ""} modeDetected=${modeDetected} isPR=${ctx.isPR}`,
  );
  // A new issue with no trigger phrase is otherwise a silent no-op; when
  // enabled, triage gets one shot at classifying it (open a PR, request a
  // review, ask for clarification, add labels) before we give up on it.
  // Explicit triggers (trigger phrase, auto_run_label/assignee) always win —
  // triage only ever runs when nothing else already matched.
  let triageHandoff: TriageHandoff | undefined;
  if (
    modeDetected === "noop" &&
    config.enableTriage &&
    (ctx.eventName === "issues" || (ctx.eventName === "issue_comment" && !ctx.isPR))
  ) {
    triageHandoff = await runTriageCheck({ ctx, config });
  }
  core.endGroup();

  if (ctx.eventName === "pull_request" && ctx.eventAction === "closed") {
    await cleanUpClosedPr(ctx);
    await emitOutputs(record);
    return;
  }

  if (modeDetected === "noop" && !triageHandoff) {
    core.info("No trigger phrase / prompt for this event; exiting with no side effects.");
    await emitOutputs(record);
    return;
  }

  // A triage-originated run always lands behind the approval gate (draft PR /
  // proposed branch) regardless of the repo's require_push_approval setting —
  // a misclassification should never push/merge unsupervised.
  if (triageHandoff) config = { ...config, requirePushApproval: true };

  // An auto-run label/assignee bypasses the trigger phrase, so the issue may have
  // no phrase to extract an instruction after — fall back to the whole triggerText
  // (already extracted by extractInstruction when the phrase is absent), and if
  // that's still empty, a configurable default instruction.
  const isAutoRun =
    ctx.eventName === "issues" &&
    ((config.autoRunLabel && ctx.eventLabel === config.autoRunLabel) ||
      (config.autoRunAssignee && ctx.eventAssignee === config.autoRunAssignee));

  const isAutoReview =
    ctx.eventName === "pull_request" &&
    Boolean(ctx.eventAction && config.autoReviewOn.includes(ctx.eventAction)) &&
    !checkContainsTrigger(ctx.triggerText, config.triggerPhrase);

  // P0-2: resolve the base instruction (CI log enrichment happens after auth).
  let instruction =
    triageHandoff?.instruction ||
    config.prompt?.trim() ||
    extractInstruction(ctx.triggerText, config.triggerPhrase) ||
    config.task?.defaultInstruction ||
    (isAutoRun ? (config.autoRunDefaultInstruction ?? "") : "") ||
    (isAutoReview ? "review this pull request" : "");
  if (!instruction) {
    core.info("Trigger matched but no instruction text was provided; exiting.");
    await emitOutputs(record);
    return;
  }

  // P0-12: mint a scoped, short-lived token — reuse triage's if it already
  // minted one (it already ran the same auth checks below for this actor).
  core.startGroup("Authorize");
  const tokenResult =
    triageHandoff?.tokenResult ??
    (await resolveToken({
      owner: ctx.owner,
      repo: ctx.repo,
      appId: core.getInput("app_id") || process.env.APP_ID,
      privateKey: core.getInput("app_private_key") || process.env.APP_PRIVATE_KEY,
      githubToken: core.getInput("github_token") || process.env.GITHUB_TOKEN,
    }));
  core.debug(`tokenSource=${tokenResult.source}`);
  const octokit = makeOctokit(tokenResult.token);
  // Only comments written by this identity can be the sticky tracking comment.
  const author: TrackingAuthor = {
    login: tokenResult.login ?? (await resolveTokenLogin(octokit, tokenResult)),
  };

  await resolvePrRefs(octokit, ctx);

  // workflow_run CI-fix: never touch fork heads; always land behind approval.
  if (ctx.eventName === "workflow_run") {
    if (isForkWorkflowRun(ctx)) {
      core.endGroup();
      await refuse(
        octokit,
        ctx,
        author,
        record,
        "Refusing workflow_run automation for a fork head (untrusted code/logs).",
      );
      return;
    }
    config = { ...config, requirePushApproval: true };
    const failure = await loadCiFailureInfo(octokit, ctx);
    if (failure) instruction = buildCiFixInstruction(instruction, failure);
  }

  record.instruction = instruction;

  // Refine to review mode when a PR mention asks for a review (or triage
  // decided this issue is actually a PR asking for one). "review and fix"
  // additionally applies the review's own single-line suggestions and lands
  // them as a commit.
  const mode: Mode = ctx.isPR && isReviewRequest(instruction) ? "review" : "agent";
  record.mode = mode;
  const applyFixes = mode === "review" && isReviewAndFixRequest(instruction);

  // P0-4: fork-PR secret protection (before any agent execution).
  const fork = forkRunAllowed(ctx, config.forkAllowLabel);
  if (!fork.allowed) {
    core.endGroup();
    await refuse(octokit, ctx, author, record, fork.reason);
    return;
  }

  // P0-3: authorization — independent checks run together. Ignore bots
  // silently, except trusted automation events (same-repo workflow_run, or
  // allow_automation_actors). Skipped for a triage handoff: runTriageCheck
  // already verified this exact actor/repo pass the same checks moments ago.
  if (!triageHandoff) {
    const automationActorAllowed =
      config.allowAutomationActors || (ctx.eventName === "workflow_run" && !isForkWorkflowRun(ctx));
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
    if (!human.ok) {
      if (automationActorAllowed) {
        core.warning(
          `Allowing non-human actor ${ctx.actor} for ${ctx.eventName} automation; landing stays approval-gated.`,
        );
        config = { ...config, requirePushApproval: true };
      } else {
        core.info(`Ignoring non-human actor: ${human.reason}`);
        record.status = "refused";
        core.endGroup();
        await emitOutputs(record);
        return;
      }
    }
    if (!perm.ok) {
      core.endGroup();
      await refuse(octokit, ctx, author, record, perm.reason);
      return;
    }
  }
  core.endGroup();

  const url = runUrl(ctx);
  const branchSuffix = buildRunBranchSuffix();

  let mcp: McpHandle | undefined;
  const artifactDir = mkdtempSync(
    join(process.env.RUNNER_TEMP || tmpdir(), "deep-agent-artifacts-"),
  );

  let commentId: number | undefined;
  // (The pre-authorization `refuse()` path renders before this point and
  // intentionally does not preserve memory.)
  let priorMemory: MemoryTurn[] = [];
  const renderBody = (state: TrackingState): string =>
    renderTrackingBody({ ...state, memory: state.memory ?? priorMemory });

  try {
    core.startGroup("Prepare run");
    // P0-5: acknowledge and find the existing tracking comment. We find (not yet
    // upsert) the comment first so prior thread memory is read before we overwrite
    // it. A triage handoff is guaranteed to have none yet (runTriageCheck only
    // hands off when its own lookup found none), so skip re-fetching it.
    const [, thread] = await Promise.all([
      addEyesReaction(octokit, ctx),
      triageHandoff ? Promise.resolve<ThreadInfo>({}) : fetchThread(octokit, ctx, author),
    ]);
    priorMemory = parseMemory(thread.trackingComment?.body);
    commentId = await upsertComment(
      octokit,
      ctx,
      thread.trackingComment?.id,
      renderBody({ status: "working", instruction, runUrl: url }),
    );

    // M2: only implement mode has a shell or MCP tools. Started inside the `try` so
    // the `finally` closes them, and nothing can leave a server keeping the action
    // alive. The isolation check comes first: stdio servers start on the same host.
    if (mode === "agent") {
      assertShellIsolation(config, ctx);
      const docker = config.shellSandbox === "docker" ? config.shellSandboxImage : undefined;
      if (docker) await prepareDockerImage(docker);
      mcp = await loadMcpTools(
        config.mcpConfig,
        docker
          ? { image: docker, network: config.mcpSandboxNetwork, workspace: rootDir }
          : undefined,
        { optional: config.mcpOptional },
      );
    }

    const apiKey = resolveProviderApiKey();
    const modelFor = (modelSpec: string) => {
      const { provider, name } = normalizeModel(modelSpec);
      return createModel({
        provider: requireProviderId(provider),
        model: name,
        apiKey,
        baseUrl: config.baseUrl,
      });
    };
    // Prefer the primary model; if construction fails and a fallback is
    // configured, swap once and continue (keeps multi-provider workflows resilient).
    let activeModelSpec = config.model;
    let activeModel: BaseChatModel;
    try {
      activeModel = modelFor(activeModelSpec);
    } catch (err) {
      if (!config.fallbackModel) throw err;
      core.warning(
        `Primary model ${activeModelSpec} failed to initialize (${err instanceof Error ? err.message : err}); falling back to ${config.fallbackModel}.`,
      );
      activeModelSpec = config.fallbackModel;
      activeModel = modelFor(activeModelSpec);
      record.model = activeModelSpec;
    }
    // Also keep the fallback ready for mid-run failures of the primary.
    let fallbackModel: BaseChatModel | undefined;
    if (config.fallbackModel && activeModelSpec !== config.fallbackModel) {
      try {
        fallbackModel = modelFor(config.fallbackModel);
      } catch (err) {
        core.warning(
          `Fallback model ${config.fallbackModel} failed to initialize (${err instanceof Error ? err.message : err}); continuing without it.`,
        );
      }
    }
    core.debug(`mode=${mode} model=${activeModelSpec} applyFixes=${applyFixes}`);
    core.endGroup();

    const flow = {
      octokit,
      ctx,
      rootDir,
      token: tokenResult.token,
      tokenSource: tokenResult.source,
      appSlug: tokenResult.appSlug,
      model: activeModel,
      fallbackModel,
      modelFor,
      instruction,
      repoConfig,
      config,
      record,
      commentId,
      url,
      branchSuffix,
      mcpTools: mcp?.tools ?? [],
      renderBody,
      priorMemory,
      threadContext: thread.context,
      artifactDir,
      cancelSignal,
      author,
    };

    core.startGroup(mode === "review" ? "Review" : "Implement");
    if (mode === "review") await runReview({ ...flow, applyFixes });
    else await runImplement(flow);
    core.endGroup();

    if (triageHandoff) {
      await finalizeTriageRun({
        octokit,
        ctx,
        config,
        filesChanged: record.filesChanged,
      });
    }
    await emitOutputs(record);
  } catch (err) {
    // Close any open log group from prepare/implement/review.
    core.endGroup();
    // P0-11: clean failure with an actionable comment.
    const message = err instanceof Error ? err.message : String(err);
    record.status = "failed";
    record.error = message;
    if (triageHandoff) {
      await finalizeTriageRun({ octokit, ctx, config, filesChanged: [], failed: true }).catch(
        () => {},
      );
    }
    if (commentId != null) {
      await updateTrackingComment(
        octokit,
        ctx,
        commentId,
        renderBody({
          status: "failed",
          instruction,
          todos: record.plan,
          summary: record.summary,
          prUrl: record.prUrl,
          branch: record.branch,
          approvalPending: record.approvalPending,
          tokens: record.tokens,
          costUsd: record.costUsd,
          error: message,
          runUrl: url,
        }),
      ).catch(() => {});
    }
    await emitOutputs(record);
    core.setFailed(`Deep Agent run failed: ${message}`);
  } finally {
    await mcp?.close().catch(() => {});
    rmSync(artifactDir, { recursive: true, force: true });
  }
}

/**
 * A closed PR no longer needs the proposed branches earlier runs pushed for it.
 * Only the action's own `deep-agent/proposed/<n>-*` namespace is touched; a
 * failure (e.g. a fork PR's read-only token) is a warning, never a failed job.
 */
async function cleanUpClosedPr(ctx: GitHubContext): Promise<void> {
  try {
    const { token } = await resolveToken({
      owner: ctx.owner,
      repo: ctx.repo,
      appId: core.getInput("app_id") || process.env.APP_ID,
      privateKey: core.getInput("app_private_key") || process.env.APP_PRIVATE_KEY,
      githubToken: core.getInput("github_token") || process.env.GITHUB_TOKEN,
    });
    const deleted = await deleteProposedBranches(makeOctokit(token), ctx);
    core.info(
      deleted.length
        ? `Deleted ${deleted.length} proposed branch(es): ${deleted.join(", ")}`
        : "No proposed branches to clean up.",
    );
  } catch (err) {
    core.warning(
      `Could not clean up proposed branches: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Post a refusal comment (when possible), set status, emit outputs, and exit cleanly. */
async function refuse(
  octokit: Octokit,
  ctx: GitHubContext,
  author: TrackingAuthor,
  record: RunRecord,
  reason: string,
): Promise<void> {
  record.status = "refused";
  record.error = reason;
  core.warning(reason);
  if (ctx.entityNumber != null) {
    await getOrCreateComment(
      octokit,
      ctx,
      author,
      renderTrackingBody({ status: "refused", error: reason }),
    ).catch(() => {});
  }
  await emitOutputs(record);
}

run().catch(async (err) => {
  const message = err instanceof Error ? err.message : String(err);
  await emitOutputs(buildFailureRecord(message, core.getInput("model") || "unknown")).catch(
    () => {},
  );
  core.setFailed(`Deep Agent action crashed: ${message}`);
});
