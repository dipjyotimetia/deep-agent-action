/**
 * The engine contract: the seam between the action's control plane and the
 * agent harness that drives the model.
 *
 * The control plane (gating, checkout, shell runner, landing, comments) stays
 * engine-neutral and talks to the agent only through `AgentEngine`. An engine
 * owns model construction, its tools (including MCP), and the agent loop, and
 * reports back an `EngineRunResult`. See docs/engines.md for the invariants a
 * new engine must keep.
 */
import type { BudgetLimits } from "../agent/cost.js";
import type { McpSandboxOptions } from "../agent/mcp.js";
import type { ShellRunner } from "../agent/shellExec.js";
import type { Config, StopReason, TokenUsage, ToolCallRecord } from "../types.js";

/** Registered engine ids. The first is the default. */
export const ENGINE_IDS = ["deepagents"] as const;
export type EngineId = (typeof ENGINE_IDS)[number];
export const DEFAULT_ENGINE: EngineId = ENGINE_IDS[0];

export function isEngineId(value: string): value is EngineId {
  return (ENGINE_IDS as readonly string[]).includes(value);
}

/** Statuses a plan item can carry. */
export const PLAN_STATUSES = ["pending", "in_progress", "completed"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

/** Narrow untrusted input (engine state, stored memory) to a plan status. */
export function isPlanStatus(value: unknown): value is PlanStatus {
  return (PLAN_STATUSES as readonly unknown[]).includes(value);
}

/** One step of the agent's plan, as mirrored to the tracking comment and memory. */
export interface PlanItem {
  content: string;
  status: PlanStatus;
}

/** A tool call or result observed during a run, in the main agent or a subagent. */
export interface EngineActivity {
  type: "tool_call" | "tool_result";
  name: string;
  /** Empty for the main agent; subagent path otherwise. */
  namespace: string[];
  /** Provider/tool-call id used to distinguish repeated calls in one namespace. */
  id?: string;
}

/** Budget ceiling for a run, plus the model used to price tokens. */
export interface BudgetOptions extends BudgetLimits {
  model: string;
}

/**
 * Ceilings and progress hooks for one run. Every engine must honor all of them:
 * the workflow's spend and runtime caps are only as strong as the engine that
 * enforces them.
 */
export interface EngineRunOptions {
  threadId: string;
  /** Called when the plan changes, debounced by `debounceMs`, plus once at the end. */
  onProgress?: (plan: PlanItem[]) => Promise<void> | void;
  onActivity?: (activity: EngineActivity) => Promise<void> | void;
  debounceMs: number;
  /** When set, meter token spend and stop the run if a ceiling is crossed. */
  budget?: BudgetOptions;
  /** When set, stop the run once it has been going this long. */
  maxRuntimeMs?: number;
  /** Max agent steps per run (defaulted by `loadConfig`). */
  recursionLimit: number;
  /** Stop repeated identical tool calls that make no plan progress. */
  maxRepeatedToolCalls?: number;
}

/** What a run produced. A deliberate early stop is a result, not an error. */
export interface EngineRunResult<TResponse = unknown> {
  plan: PlanItem[];
  /** The agent's closing message. */
  summary: string;
  tokens: TokenUsage;
  /** Set when the run was stopped early by a budget, runtime, or loop ceiling. */
  stopped?: StopReason;
  /** Safe, human-readable explanation for a deliberate stalled stop. */
  stopDetail?: string;
  /** Deduplicated tool activity across the main agent and subagents. */
  activities: EngineActivity[];
  /** Estimated spend across all models, when every metered call could be priced. */
  costUsd?: number;
  /**
   * The structured response a review run returns. It is untrusted: the review
   * flow validates it against `ReviewResponseSchema` before using it.
   */
  structuredResponse?: TResponse;
}

/** Inputs shared by both kinds of task. Prompts are rendered by the control plane. */
interface EngineTaskBase {
  /** The checkout. The engine's file tools must not reach outside it. */
  rootDir: string;
  systemPrompt: string;
  /** The user turn, with issue/PR text already fenced as untrusted data. */
  userMessage: string;
  /** Sink for shell tool-call records (allowed and blocked), for the audit output. */
  toolCallRecord: ToolCallRecord[];
  /**
   * Whether repository guidance (`.deepagents/`) may shape the agent. False
   * for an untrusted fork head, whose guidance would act as instructions.
   */
  trustRepoGuidance: boolean;
  /** Directory outside the checkout for harness artifacts. */
  artifactDir: string;
}

/** Edit the checkout. The control plane lands whatever is left when this returns. */
export interface ImplementTask extends EngineTaskBase {
  /**
   * Runs every model-directed command. An engine must send all command
   * execution through it, so the sandbox and `terminateAll` before landing hold.
   */
  shellRunner: ShellRunner;
  /** Incomplete plan from the previous turn, for `@agent resume`. */
  resumePlan?: PlanItem[];
}

/** Read the checkout and return structured findings. No writes, no shell. */
export type ReviewTask = EngineTaskBase;

/** A prepared engine for one action run. */
export interface AgentEngine {
  readonly id: EngineId;
  /** The provider-prefixed model actually in use, after any fallback. */
  readonly modelSpec: string;
  implement(task: ImplementTask, options: EngineRunOptions): Promise<EngineRunResult>;
  review(task: ReviewTask, options: EngineRunOptions): Promise<EngineRunResult>;
  /** Release anything the engine started (MCP servers, clients). Must not throw. */
  close(): Promise<void>;
}

/** What an engine factory gets to prepare itself. */
export interface EngineSetup {
  config: Config;
  /** Implement ("agent") runs get MCP tools; review runs are read-only. */
  mode: "agent" | "review";
  /** Set when stdio MCP servers must run in the sandbox. */
  mcpSandbox?: McpSandboxOptions;
}

export type EngineFactory = (setup: EngineSetup) => Promise<AgentEngine>;
