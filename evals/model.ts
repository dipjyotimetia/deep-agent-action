import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { createModel, requireProviderId } from "../src/agent/model.js";
import { normalizeModel } from "../src/config.js";
import type { EvalCase } from "./types.js";
import { replayModel, type ReplayKind } from "./replay.js";

/** Default model for live evals, matching the action's default. */
export const DEFAULT_EVAL_MODEL = "claude-sonnet-5";

/** The provider key, read from the same variables the action reads. */
export function providerApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return (
    env.PROVIDER_API_KEY ||
    env.ANTHROPIC_API_KEY ||
    env.OPENAI_API_KEY ||
    env.GOOGLE_API_KEY ||
    env.OPENROUTER_API_KEY ||
    undefined
  );
}

/** What drives a run: a live model, or a case's scripted trajectory replayed offline. */
export type ModelChoice = { model: string; baseUrl?: string } | { replay: ReplayKind };

/** Label for reports: the provider-prefixed model id, or `replay:<kind>`. */
export function modelLabel(choice: ModelChoice): string {
  return "replay" in choice ? `replay:${choice.replay}` : normalizeModel(choice.model).full;
}

/**
 * A fresh model for one run of one case. Live models are built through the
 * action's own `createModel` (static imports, same providers); a replay needs
 * no key or network.
 */
export function modelFor(choice: ModelChoice, c: EvalCase): BaseChatModel {
  if ("replay" in choice) return replayModel(c, choice.replay);
  const spec = normalizeModel(choice.model);
  return createModel({
    provider: requireProviderId(spec.provider),
    model: spec.name,
    apiKey: providerApiKey(),
    baseUrl: choice.baseUrl,
  });
}
