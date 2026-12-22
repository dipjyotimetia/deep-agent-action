import * as core from "@actions/core";
import { buildAgent } from "../agent/createAgent.js";
import { buildSystemPrompt, buildUserMessage } from "../agent/prompt.js";
import type { StreamResult } from "../agent/stream.js";
import { githubServerUrl } from "../github/client.js";
import { isUntrustedPrHead } from "../github/fork.js";
import { appendTurn, buildMemoryContext } from "../github/memory.js";
import {
  captureGitTrust,
  checkoutBranch,
  checkoutIssueBranchIfExists,
  checkoutPrHead,
  generateBranchName,
  getCurrentBranch,
  runGit,
  stripCheckoutCredentials,
} from "../github/ops.js";
import { isResumeRequest } from "../modes/detector.js";
import { ciHeadMovedNote, workflowRunFromPayload } from "../github/ciFailure.js";
import {
  applyLandResult,
  assertVerifiedCommitsAuth,
  createShellRunner,
  landChangesForRun,
  postFinalComment,
  streamIntoRecord,
  systemPromptFor,
  type FlowParams,
} from "./shared.js";
import { errorMessage } from "../errors.js";

/** Agent (implement) flow: edit files, then branch/PR or push (with optional approval gate). */
export async function runImplement(p: FlowParams): Promise<void> {
  const { ctx, rootDir, instruction, config, record, branchSuffix } = p;
  const isPRMode = ctx.isPR;

  // Fail fast (before spending an agent run) rather than silently falling
  // back to unsigned commits when verified_commits is requested without App auth.
  assertVerifiedCommitsAuth(config, p.tokenSource);
  stripCheckoutCredentials(rootDir, `${githubServerUrl()}/${ctx.owner}/${ctx.repo}.git`);

  // PR mode: switch to the PR head so the agent edits the right branch.
  if (isPRMode && ctx.prHeadRef) checkoutPrHead(rootDir, p.token, ctx);

  // Issue/dispatch mode: capture the true default branch before any checkout,
  // then continue on the issue's existing deep-agent branch if a prior
  // mention already created one, so this run extends the same branch/PR
  // instead of opening a new one.
  let baseBranch: string | undefined;
  let continuingBranch = false;
  // A CI failure with no PR happened on a branch push: work on that branch (the
  // workflow_run checkout is the default branch), and propose the fix against it.
  if (!isPRMode && ctx.eventName === "workflow_run" && ctx.prHeadRef) {
    try {
      checkoutBranch(rootDir, p.token, ctx.owner, ctx.repo, ctx.prHeadRef);
    } catch (err) {
      // e.g. a tag push: there is no branch to propose against.
      core.warning(
        `Could not check out the failing branch ${ctx.prHeadRef}; working on the current checkout (${errorMessage(err)}).`,
      );
    }
  }
  if (!isPRMode) {
    baseBranch = getCurrentBranch(rootDir);
    if (ctx.entityNumber != null) {
      const branch = generateBranchName(ctx, branchSuffix);
      continuingBranch = checkoutIssueBranchIfExists(rootDir, p.token, ctx.owner, ctx.repo, branch);
    }
  }

  const agentInstruction =
    ctx.eventName === "workflow_run"
      ? instruction +
        ciHeadMovedNote(
          workflowRunFromPayload(ctx.payload)?.head_sha ?? undefined,
          runGit(["rev-parse", "HEAD"], rootDir),
        )
      : instruction;

  const gitTrust = captureGitTrust(rootDir);
  const shell = createShellRunner(config, rootDir);
  await shell.prepare();

  const agent = buildAgent({
    model: p.model,
    modelSpec: config.model,
    rootDir,
    mode: "implement",
    systemPrompt: systemPromptFor(p, buildSystemPrompt(ctx, { isPRMode })),
    harnessProfile: config.harnessProfile,
    filesystemPermissions: config.filesystemPermissions,
    allowedCommands: config.allowedCommands,
    deniedCommands: config.deniedCommands,
    shellTimeoutSeconds: config.shellTimeoutSeconds,
    toolCallRecord: record.toolCalls,
    extraTools: p.mcpTools,
    subagents: config.subagents,
    subagentModelFor: p.modelFor,
    shellRunner: shell,
    fallbackModel: p.fallbackModel,
    trustRepoGuidance: !isUntrustedPrHead(ctx),
    artifactDir: p.artifactDir,
  });

  // "continue"/"resume" seeds the prior turn's incomplete todo list directly
  // into the agent's initial state, so the plan picks up where it left off
  // instead of starting over.
  const resume = isResumeRequest(instruction);
  const resumeTodos = resume ? p.priorMemory.at(-1)?.openTodos : undefined;

  const landArgs = { isPRMode, instruction, branchSuffix, continuingBranch, baseBranch };

  let result: StreamResult;
  try {
    result = await streamIntoRecord(p, agent, {
      messages: [
        {
          role: "user",
          content: buildUserMessage(
            agentInstruction,
            ctx,
            buildMemoryContext(p.priorMemory, { resume }),
            p.threadContext,
          ),
        },
      ],
      ...(resumeTodos?.length ? { todos: resumeTodos } : {}),
    });
  } catch (err) {
    // A provider or infrastructure failure shouldn't discard finished edits:
    // propose them for review, then report the original failure.
    await shell.terminateAll();
    try {
      applyLandResult(
        record,
        await landChangesForRun(p, gitTrust, { ...landArgs, requireApproval: true }),
      );
    } catch (landErr) {
      core.warning(
        `Could not land partial work: ${landErr instanceof Error ? landErr.message : String(landErr)}`,
      );
    }
    throw err;
  }
  // Nothing the agent started may still be writing while the control plane lands.
  await shell.terminateAll();
  record.summary = result.summary;

  // P0-7 + M4: commit + open PR / push, gated by approval when configured. A
  // budget or runtime stop forces the approval path so partial work lands as a
  // draft for review rather than directly on a branch.
  applyLandResult(
    record,
    await landChangesForRun(p, gitTrust, {
      ...landArgs,
      requireApproval: config.requirePushApproval || record.stopReason != null,
    }),
  );
  record.status = "success";

  await postFinalComment(p, {
    todos: record.plan,
    summary: record.summary,
    memory: appendTurn(p.priorMemory, {
      instruction,
      summary: record.summary ?? "",
      prUrl: record.prUrl,
      openTodos: record.plan,
    }),
  });
}
