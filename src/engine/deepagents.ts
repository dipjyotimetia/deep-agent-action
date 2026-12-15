import * as core from "@actions/core";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { DynamicStructuredTool } from "@langchain/core/tools";
import { normalizeModel, resolveProviderApiKey } from "../config.js";
import { buildAgent } from "../agent/createAgent.js";
import { loadMcpTools } from "../agent/mcp.js";
import { createModel, requireProviderId } from "../agent/model.js";
import { runAgentStream } from "../agent/stream.js";
import type { Config } from "../types.js";
import type {
  AgentEngine,
  EngineFactory,
  EngineRunOptions,
  EngineRunResult,
  ImplementTask,
  ReviewTask,
} from "./types.js";

/** What the deepagents engine runs with, once its model and tools exist. */
export interface DeepAgentsEngineDeps {
  config: Config;
  /** Statically imported LangChain chat model (see CLAUDE.md: never a string). */
  model: BaseChatModel;
  /** The provider-prefixed id `model` was built from, after any fallback. */
  modelSpec: string;
  /** Builds a statically imported provider model for a specialist subagent override. */
  modelFor: (modelSpec: string) => BaseChatModel;
  /** MCP tools for implement mode. */
  mcpTools?: DynamicStructuredTool[];
  /** Releases what setup started; defaults to a no-op. */
  close?: () => Promise<void>;
}

/**
 * The LangChain Deep Agents engine: a `createDeepAgent` graph per task, driven
 * by `runAgentStream`. Engine-specific inputs (`harness_profile`,
 * `filesystem_permissions`, `subagents`) are read from the config here.
 */
export function createDeepAgentsEngine(deps: DeepAgentsEngineDeps): AgentEngine {
  const { config } = deps;
  const common = (task: ImplementTask | ReviewTask) => ({
    model: deps.model,
    modelSpec: deps.modelSpec,
    rootDir: task.rootDir,
    systemPrompt: task.systemPrompt,
    harnessProfile: config.harnessProfile,
    filesystemPermissions: config.filesystemPermissions,
    allowedCommands: config.allowedCommands,
    deniedCommands: config.deniedCommands,
    shellTimeoutSeconds: config.shellTimeoutSeconds,
    toolCallRecord: task.toolCallRecord,
    trustRepoGuidance: task.trustRepoGuidance,
    artifactDir: task.artifactDir,
  });

  return {
    id: "deepagents",
    modelSpec: deps.modelSpec,

    async implement(task: ImplementTask, options: EngineRunOptions): Promise<EngineRunResult> {
      const agent = buildAgent({
        ...common(task),
        mode: "implement",
        extraTools: deps.mcpTools ?? [],
        subagents: config.subagents,
        subagentModelFor: deps.modelFor,
        shellRunner: task.shellRunner,
      });
      return runAgentStream(
        agent,
        {
          messages: [{ role: "user", content: task.userMessage }],
          // Seeds the harness's `todos` state, so the plan picks up where it left off.
          ...(task.resumePlan?.length ? { todos: task.resumePlan } : {}),
        },
        options,
      );
    },

    async review(task: ReviewTask, options: EngineRunOptions): Promise<EngineRunResult> {
      const agent = buildAgent({ ...common(task), mode: "review" });
      return runAgentStream(
        agent,
        { messages: [{ role: "user", content: task.userMessage }] },
        options,
      );
    },

    close: deps.close ?? (async () => {}),
  };
}

/**
 * Build the primary model, falling back once to `fallback_model` if construction
 * fails, so multi-provider workflows stay resilient.
 */
export function resolveModel(
  config: Pick<Config, "model" | "fallbackModel">,
  modelFor: (modelSpec: string) => BaseChatModel,
): { model: BaseChatModel; modelSpec: string } {
  try {
    return { model: modelFor(config.model), modelSpec: config.model };
  } catch (err) {
    if (!config.fallbackModel) throw err;
    core.warning(
      `Primary model ${config.model} failed to initialize (${err instanceof Error ? err.message : err}); falling back to ${config.fallbackModel}.`,
    );
    return { model: modelFor(config.fallbackModel), modelSpec: config.fallbackModel };
  }
}

/** Prepare the deepagents engine: provider models first, then MCP servers. */
export const setupDeepAgentsEngine: EngineFactory = async ({ config, mode, mcpSandbox }) => {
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
  // Models first: constructing one starts nothing, so a failure here leaves no
  // MCP server running.
  const { model, modelSpec } = resolveModel(config, modelFor);
  // Only implement mode has MCP tools.
  const mcp = mode === "agent" ? await loadMcpTools(config.mcpConfig, mcpSandbox) : undefined;
  return createDeepAgentsEngine({
    config,
    model,
    modelSpec,
    modelFor,
    mcpTools: mcp?.tools ?? [],
    close: async () => {
      await mcp?.close().catch(() => {});
    },
  });
};
