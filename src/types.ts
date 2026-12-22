/**
 * Shared types for the Deep Agent Action control plane.
 */

import type { TaskPreset } from "./modes/tasks.js";
import type { TriageLabels } from "./modes/triageLabels.js";
import type { FilesystemPermission, HarnessProfile } from "deepagents";
import type { DeepAgentSubagentConfig } from "./agent/subagents.js";
import type { Todo } from "langchain";
import type { ReviewFinding } from "./github/review.js";
import type { StreamActivity } from "./agent/stream.js";

/** GitHub events this action understands. */
export type SupportedEventName =
  | "issue_comment"
  | "pull_request_review_comment"
  | "pull_request_review"
  | "issues"
  | "pull_request"
  | "workflow_dispatch"
  | "schedule"
  | "workflow_run";

/** A supported webhook name, or `other` after `parseEventName` rejects the rest. */
export type ParsedEventName = SupportedEventName | "other";

/**
 * Execution mode resolved from the event:
 *  - "agent": implement a change (edit files → branch/PR).
 *  - "review": review a PR diff and post inline comments (no edits).
 *  - "noop": nothing to do; exit cleanly.
 */
export type Mode = "agent" | "review" | "noop";

/** The diff position of an inline pull request review comment. */
export interface ReviewCommentLocation {
  path: string;
  line?: number;
  startLine?: number;
  diffHunk?: string;
}

/** Normalized, provider-agnostic view of the triggering GitHub event. */
export interface GitHubContext {
  eventName: ParsedEventName;
  eventAction?: string;
  owner: string;
  repo: string;
  /** The login of the actor that triggered the run. */
  actor: string;
  /** Issue or PR number, when the event is tied to one. */
  entityNumber?: number;
  /** True when the event is attached to a pull request (PR, PR review comment, or issue_comment on a PR). */
  isPR: boolean;
  /** The comment / issue / PR body text that may contain the trigger phrase. */
  triggerText?: string;
  /**
   * For an `edited` event, the trigger text before the edit (from the payload's
   * `changes`). Lets an edit trigger only when it adds the trigger phrase.
   */
  previousTriggerText?: string;
  /**
   * Where an inline review comment that triggered the run sits in the diff, so
   * "@agent fix this" knows what "this" is.
   */
  reviewCommentLocation?: ReviewCommentLocation;
  /** The id of the comment that triggered the run, when applicable. */
  commentId?: number;
  /** True when this is a PR review comment (uses the pulls review-comment API). */
  isPullRequestReviewComment: boolean;
  /** Fork info for PR events. */
  prHeadRepoFullName?: string;
  prBaseRepoFullName?: string;
  prHeadRef?: string;
  /** The PR's base branch, fetched alongside the head so the agent can diff against it. */
  prBaseRef?: string;
  /** Labels on the issue/PR, used for maintainer gating of fork runs. */
  labels: string[];
  /** The label just added by this specific `labeled` event, if any. */
  eventLabel?: string;
  /** The user just assigned by this specific `assigned` event, if any. */
  eventAssignee?: string;
  /**
   * For `workflow_run` events: the conclusion of the observed run
   * (`success` / `failure` / …).
   */
  workflowRunConclusion?: string;
  /** Raw event payload for anything not normalized above. */
  payload: unknown;
}

/** Container network for the shell sandbox and for sandboxed stdio MCP servers. */
export type ShellNetwork = "none" | "bridge";

/**
 * Where model-directed shell commands run. `docker` always carries an image.
 * `none` is the workflow accepting the runner as the boundary. `auto` means no
 * image was configured, so runs driven by outside input are refused. `none`
 * wins over a configured image; `auto` promotes to `docker` when an image is set.
 */
export type ShellSandboxConfig =
  | {
      shellSandbox: "auto" | "none";
      shellSandboxImage?: string;
      shellSandboxNetwork: ShellNetwork;
      /** Container network for stdio MCP servers under `shellSandbox: "docker"`. */
      mcpSandboxNetwork: ShellNetwork;
    }
  | {
      shellSandbox: "docker";
      shellSandboxImage: string;
      shellSandboxNetwork: ShellNetwork;
      /** Container network for stdio MCP servers under `shellSandbox: "docker"`. */
      mcpSandboxNetwork: ShellNetwork;
    };

/** Action inputs other than the shell-sandbox discriminant. */
export interface ConfigBase {
  triggerPhrase: string;
  /** Explicit prompt for workflow_dispatch (bypasses the phrase). */
  prompt?: string;
  /**
   * Ready-made task preset (`fix-ci`, `changelog`, `docs`, `maintenance`,
   * `security-audit`). Supplies a default instruction and system-prompt suffix.
   */
  task?: TaskPreset;
  /**
   * Opt-in bare `pull_request` actions that auto-trigger review mode without a
   * mention (e.g. `opened,synchronize,ready_for_review`). Empty = mention-only.
   */
  autoReviewOn: string[];
  /** Provider-prefixed model id, e.g. "anthropic:claude-sonnet-5". */
  model: string;
  /**
   * Optional fallback provider-prefixed model used when the primary model
   * cannot be constructed (missing package behavior, bad id, etc.).
   */
  fallbackModel?: string;
  /** Base URL for the `openai-compatible` provider (Groq, xAI, DeepSeek, Ollama, vLLM, …). */
  baseUrl?: string;
  /**
   * When true, bot actors may trigger `schedule` / `workflow_run` automation
   * runs. Same-repo `workflow_run` failures with a task/prompt already allow
   * bots so CI-fix workflows are usable; this flag extends that to other cases.
   */
  allowAutomationActors: boolean;
  allowedPermissions: string[];
  allowedCommands: string[];
  deniedCommands: string[];
  /** Label that a write-access user can apply to authorize a fork-PR run. */
  forkAllowLabel?: string;
  /** Label that, when applied to an issue, triggers the agent without a trigger-phrase match. */
  autoRunLabel?: string;
  /** User that, when assigned to an issue, triggers the agent without a trigger-phrase match. */
  autoRunAssignee?: string;
  /** Instruction used for an auto-run (label/assignee) event when the issue has no usable text. */
  autoRunDefaultInstruction?: string;
  /** When true, gate landing of changes behind human review (draft PR / proposed branch). */
  requirePushApproval: boolean;
  /**
   * When true, land commits via the GitHub App's `createCommitOnBranch`
   * GraphQL mutation (shows as "Verified" on GitHub) instead of `git push`.
   * Requires GitHub App auth; file-mode/symlink changes are not preserved.
   */
  verifiedCommits: boolean;
  /**
   * When true, a new issue with no trigger phrase is classified by a cheap
   * one-shot model call that decides whether to open a PR, request a review,
   * ask for clarification, add labels, or do nothing. Default off — this
   * changes behavior on every untriggered issue.
   */
  enableTriage: boolean;
  /** Labels the triage classifier may apply; anything outside this list is ignored. */
  triageAllowedLabels: string[];
  /** Model used for the triage classification call; defaults to `model`. */
  triageModel?: string;
  /** Named, visible GitHub labels that encode the opt-in triage lifecycle. */
  triageLabels: TriageLabels;
  /** Extra bot logins whose comments must never wake a waiting triage state. */
  triageBotLogins: string[];
  /** Automatic triage failures permitted before retries require manual intervention. */
  triageMaxFailedAttempts: number;
  /** Raw MCP server config JSON (optional); empty string when unset. */
  mcpConfig: string;
  /** When true, MCP servers that fail to load are skipped instead of failing the run. */
  mcpOptional: boolean;
  /** Optional validated deepagents harness profile. */
  harnessProfile?: HarnessProfile;
  /** Optional validated deepagents filesystem permission rules. */
  filesystemPermissions?: FilesystemPermission[];
  /** Optional validated synchronous specialist-subagent declarations. */
  subagents?: DeepAgentSubagentConfig[];
  /** Immutable protected paths plus workflow-owner extensions that can never be published. */
  protectedPaths: string[];
  shellTimeoutSeconds: number;
  /** Minimum interval between tracking-comment edits, ms. */
  commentDebounceMs: number;
  /** Abort the run once estimated spend reaches this many USD (needs a known model price). */
  maxCostUsd?: number;
  /** Abort the run once cumulative billed tokens (input + output) reach this many. */
  maxTotalTokens?: number;
  /** Abort the agent once it has run this many minutes; partial work lands for review. */
  maxRuntimeMinutes?: number;
  /** Max agent super-steps per run (defaults to 150). */
  recursionLimit: number;
  /** Stop repeated identical tool calls that make no canonical todo progress. */
  maxRepeatedToolCalls: number;
}

/** Parsed action inputs. The sandbox half is a discriminant, so docker always has an image. */
export type Config = ConfigBase & ShellSandboxConfig;

/** Token usage for a run. */
export interface TokenUsage {
  /** All input tokens, cached ones included. */
  input: number;
  output: number;
  /** Of `input`, tokens read from the provider's prompt cache (billed at a discount). */
  cacheRead?: number;
  /** Of `input`, tokens written to the prompt cache (billed at a premium on some providers). */
  cacheWrite?: number;
}

/** Outcome status surfaced as the `status` output. */
export type RunStatus = "success" | "skipped" | "refused" | "failed";

/** Why a run was deliberately stopped early (partial work lands for review). */
export type StopReason = "budget" | "timeout" | "stalled" | "cancelled";

/** One recorded tool invocation for the audit record. */
export interface ToolCallRecord {
  name: string;
  args?: unknown;
  blocked?: boolean;
  reason?: string;
}

/** Structured, retained record of a run (the `result_json` output + artifact). */
export interface RunRecord {
  status: RunStatus;
  mode: Mode;
  model: string;
  instruction?: string;
  plan: Todo[];
  toolCalls: ToolCallRecord[];
  filesChanged: string[];
  prUrl?: string;
  branch?: string;
  /** Tip commit SHA after a successful control-plane land. */
  commitSha?: string;
  summary?: string;
  /** Ready-made task id when a preset drove the run. */
  task?: string;
  /** Review findings when mode is review (also exposed as findings_json). */
  findings?: ReviewFinding[];
  error?: string;
  tokens?: TokenUsage;
  costUsd?: number;
  /** True when changes were gated behind approval (draft PR / proposed branch). */
  approvalPending?: boolean;
  /** Set when the run was deliberately stopped early (budget, runtime, or stalled loop). */
  stopReason?: StopReason;
  /** Safe detail for a stalled stop; never contains raw tool arguments. */
  stopDetail?: string;
  /** Deduplicated tool/subagent activity observed during the run. */
  activities?: StreamActivity[];
}
