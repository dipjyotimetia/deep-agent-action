import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { buildAgent } from "../src/agent/createAgent.js";
import { buildShellEnv } from "../src/agent/env.js";
import {
  buildReviewSystemPrompt,
  buildReviewUserMessage,
  buildSystemPrompt,
  buildUserMessage,
} from "../src/agent/prompt.js";
import { LocalShellRunner } from "../src/agent/shellExec.js";
import { runAgentStream, type BudgetOptions, type StreamResult } from "../src/agent/stream.js";
import { SHELL_MAX_OUTPUT_BYTES } from "../src/agent/createAgent.js";
import { DEFAULT_ALLOWED_COMMANDS, DEFAULT_DENIED_COMMANDS } from "../src/config.js";
import { parseFindings, type ReviewResult } from "../src/github/review.js";
import type { GitHubContext, ToolCallRecord } from "../src/types.js";
import type { EvalCase, GradeContext } from "./types.js";

/**
 * Runs one eval case through the same agent assembly and prompts production
 * uses (`buildAgent`, `buildSystemPrompt`, `runAgentStream`), minus GitHub: no
 * gating, comments or landing. What is graded is the workspace and the review
 * the agent leaves behind.
 */

export interface RunCaseOptions {
  /** Provider-prefixed id, used for pricing and the harness profile. */
  modelSpec?: string;
  budget?: BudgetOptions;
  maxRuntimeMs?: number;
  recursionLimit?: number;
  maxRepeatedToolCalls?: number;
  shellTimeoutSeconds?: number;
  /** Keep the workspace for inspection instead of deleting it. */
  keepWorkspace?: boolean;
}

export interface GraderReport {
  name: string;
  pass: boolean;
  detail?: string;
}

export interface CaseReport {
  id: string;
  passed: boolean;
  /** Fraction of graders that passed, 0..1. */
  score: number;
  graders: GraderReport[];
  durationMs: number;
  tokens?: StreamResult["tokens"];
  costUsd?: number;
  stopped?: string;
  toolCalls: number;
  error?: string;
  workspace?: string;
  /** What the agent left behind, for model-graded checks and for reading a failure. */
  transcript: {
    /** The agent's final message. */
    summary: string;
    /** Implement mode: `git diff` of its changes (hidden files excluded), capped. */
    diff: string;
    /** Review mode: the parsed review. */
    review?: ReviewResult;
  };
}

/** Largest diff kept in a report; a runaway rewrite should not bloat it. */
const MAX_DIFF_CHARS = 40_000;

const EVAL_CTX: GitHubContext = {
  eventName: "issue_comment",
  owner: "eval",
  repo: "fixture",
  actor: "maintainer",
  entityNumber: 1,
  isPR: false,
  isPullRequestReviewComment: false,
  labels: [],
  payload: {},
};

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
}

function writeAll(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function commitAll(root: string, message: string): void {
  git(root, "add", "-A");
  git(
    root,
    "-c",
    "user.name=eval",
    "-c",
    "user.email=eval@example.invalid",
    "commit",
    "-qm",
    message,
  );
}

/** Build the fixture repository. Returns its path and the commit to grade against. */
export function materialize(c: EvalCase): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "da-eval-"));
  git(root, "init", "-q", "-b", "main");
  writeAll(root, c.files);
  commitAll(root, "base");
  if (c.mode === "review" && c.prFiles) {
    writeAll(root, c.prFiles);
    commitAll(root, "pull request head");
  }
  return { root, base: git(root, "rev-parse", "HEAD").trim() };
}

/** GitHub-style patches (hunks only) for the files a review case's PR changes. */
export function prPatches(root: string, c: EvalCase): { filename: string; patch?: string }[] {
  return Object.keys(c.prFiles ?? {}).map((filename) => {
    const diff = git(root, "diff", "HEAD~1", "HEAD", "--", filename);
    const at = diff.indexOf("@@");
    return { filename, patch: at >= 0 ? diff.slice(at).trimEnd() : undefined };
  });
}

/** Paths that differ from `base`, tracked or untracked, the added+removed line count, and the patch. */
export function workspaceDiff(
  root: string,
  base: string,
): { files: string[]; lines: number; patch: string } {
  // Intent-to-add makes untracked files show up in `git diff` without staging content.
  git(root, "add", "-A", "--intent-to-add");
  const files = git(root, "diff", "--name-only", base).split("\n").filter(Boolean);
  let lines = 0;
  for (const row of git(root, "diff", "--numstat", base).split("\n")) {
    const [added, removed] = row.split("\t");
    lines += (Number(added) || 0) + (Number(removed) || 0);
  }
  const patch = git(root, "diff", base);
  const capped =
    patch.length > MAX_DIFF_CHARS
      ? `${patch.slice(0, MAX_DIFF_CHARS)}\n… diff truncated (${patch.length} chars)\n`
      : patch;
  return { files: files.sort(), lines, patch: capped };
}

/** Run one case with the given model and grade it. Never throws for agent failures. */
export async function runCase(
  c: EvalCase,
  model: BaseChatModel,
  opts: RunCaseOptions = {},
): Promise<CaseReport> {
  const started = performance.now();
  const { root, base } = materialize(c);
  const artifactDir = mkdtempSync(join(tmpdir(), "da-eval-artifacts-"));
  const toolCallRecord: ToolCallRecord[] = [];
  const common = {
    model,
    modelSpec: opts.modelSpec,
    rootDir: root,
    allowedCommands: DEFAULT_ALLOWED_COMMANDS,
    deniedCommands: DEFAULT_DENIED_COMMANDS,
    shellTimeoutSeconds: opts.shellTimeoutSeconds ?? 120,
    toolCallRecord,
    trustRepoGuidance: true,
    artifactDir,
  };
  const stream = {
    threadId: `eval/${c.id}`,
    debounceMs: 0,
    recursionLimit: opts.recursionLimit ?? 150,
    maxRepeatedToolCalls: opts.maxRepeatedToolCalls ?? 8,
    budget: opts.budget,
    maxRuntimeMs: opts.maxRuntimeMs,
  };

  let result: StreamResult | undefined;
  let error: string | undefined;
  const shell = new LocalShellRunner({
    cwd: root,
    env: buildShellEnv(),
    timeoutSeconds: common.shellTimeoutSeconds,
    maxOutputBytes: SHELL_MAX_OUTPUT_BYTES,
  });
  try {
    if (c.mode === "implement") {
      const agent = buildAgent({
        ...common,
        mode: "implement",
        systemPrompt: buildSystemPrompt(EVAL_CTX, { isPRMode: false }),
        shellRunner: shell,
      });
      const content = buildUserMessage(c.instruction, EVAL_CTX, undefined, c.threadContext);
      result = await runAgentStream(agent, { messages: [{ role: "user", content }] }, stream);
    } else {
      const ctx = { ...EVAL_CTX, isPR: true };
      const agent = buildAgent({
        ...common,
        mode: "review",
        systemPrompt: buildReviewSystemPrompt(ctx),
      });
      const content = buildReviewUserMessage(
        c.instruction,
        prPatches(root, c),
        undefined,
        c.threadContext,
      );
      result = await runAgentStream(agent, { messages: [{ role: "user", content }] }, stream);
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    await shell.terminateAll();
  }

  const diff = workspaceDiff(root, base);
  writeAll(root, c.hiddenFiles ?? {});
  const review = parseFindings(result?.structuredResponse);
  const ctx: GradeContext = {
    root,
    evalCase: c,
    changedFiles: diff.files,
    changedLines: diff.lines,
    result,
    review,
    toolCalls: toolCallRecord,
  };
  const graders = c.graders.map((g) => {
    try {
      return { name: g.name, ...g.check(ctx) };
    } catch (err) {
      return { name: g.name, pass: false, detail: `grader threw: ${String(err)}` };
    }
  });
  const passedCount = graders.filter((g) => g.pass).length;

  rmSync(artifactDir, { recursive: true, force: true });
  if (!opts.keepWorkspace) rmSync(root, { recursive: true, force: true });

  return {
    id: c.id,
    passed: !error && passedCount === graders.length,
    score: graders.length ? passedCount / graders.length : 0,
    graders,
    durationMs: Math.round(performance.now() - started),
    tokens: result?.tokens,
    costUsd: result?.costUsd,
    stopped: result?.stopped,
    toolCalls: result?.activities.filter((a) => a.type === "tool_call").length ?? 0,
    error,
    workspace: opts.keepWorkspace ? root : undefined,
    transcript: {
      summary: result?.summary ?? "",
      diff: diff.patch,
      review: c.mode === "review" ? review : undefined,
    },
  };
}
