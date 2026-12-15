import type { TokenUsage } from "../types.js";

interface Price {
  match: RegExp;
  inPerM: number;
  outPerM: number;
  /** Cache-read price as a fraction of `inPerM`. */
  cacheRead: number;
  /** Cache-write price as a fraction of `inPerM`. */
  cacheWrite: number;
}

/**
 * Rough USD list price per 1M tokens, matched by model-name substring, first
 * match wins. Estimates only, as of PRICES_AS_OF: check each provider's pricing
 * page when refreshing (Anthropic: https://docs.claude.com/en/docs/about-claude/pricing).
 * Cache multipliers lean high where providers differ by model, so a budget errs
 * toward stopping early rather than overspending.
 */
export const PRICES_AS_OF = "2026-12";
const PRICES: ReadonlyArray<Price> = [
  // Opus 4 and 4.1 (and Claude 3 Opus) kept the original Opus price; later Opus is cheaper.
  {
    match: /claude-3-opus|claude-opus-4(?:-1)?(?:-\d{8})?(?:-v\d+(?::\d+)?)?$/i,
    inPerM: 15,
    outPerM: 75,
    cacheRead: 0.1,
    cacheWrite: 1.25,
  },
  { match: /claude.*opus/i, inPerM: 5, outPerM: 25, cacheRead: 0.1, cacheWrite: 1.25 },
  { match: /claude.*sonnet/i, inPerM: 3, outPerM: 15, cacheRead: 0.1, cacheWrite: 1.25 },
  { match: /claude.*haiku/i, inPerM: 1, outPerM: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  { match: /gpt.*mini|o\d.*mini/i, inPerM: 0.6, outPerM: 2.4, cacheRead: 0.5, cacheWrite: 1 },
  { match: /gpt|o\d/i, inPerM: 2.5, outPerM: 10, cacheRead: 0.5, cacheWrite: 1 },
  { match: /gemini.*flash/i, inPerM: 0.3, outPerM: 2.5, cacheRead: 0.25, cacheWrite: 1 },
  { match: /gemini/i, inPerM: 1.25, outPerM: 10, cacheRead: 0.25, cacheWrite: 1 },
];

/**
 * Unrounded USD price of some token usage, or undefined for unknown models.
 * Cached input is priced separately: in a long agent loop most input is a cache
 * read, and pricing it at the full rate overstates cost several times over.
 */
export function priceUsd(model: string, tokens: TokenUsage): number | undefined {
  const price = PRICES.find((p) => p.match.test(model));
  if (!price) return undefined;
  const cacheRead = Math.max(0, tokens.cacheRead ?? 0);
  const cacheWrite = Math.max(0, tokens.cacheWrite ?? 0);
  const uncached = Math.max(0, tokens.input - cacheRead - cacheWrite);
  const inputUsd =
    uncached * price.inPerM +
    cacheRead * price.inPerM * price.cacheRead +
    cacheWrite * price.inPerM * price.cacheWrite;
  return (inputUsd + tokens.output * price.outPerM) / 1_000_000;
}

/** Round a USD amount for reporting. */
export function roundUsd(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}

/**
 * Estimate run cost in USD from token usage, matched by model name.
 * Returns undefined for unknown models (caller reports tokens only).
 */
export function estimateCostUsd(model: string, tokens: TokenUsage): number | undefined {
  const usd = priceUsd(model, tokens);
  return usd === undefined ? undefined : roundUsd(usd);
}

/** Optional ceilings for a run; either, both, or neither may be set. */
export interface BudgetLimits {
  /** Stop once estimated spend reaches this many USD (needs a known model price). */
  maxCostUsd?: number;
  /** Stop once cumulative billed tokens (input + output) reach this many. */
  maxTotalTokens?: number;
}

export interface BudgetVerdict {
  exceeded: boolean;
  reason?: string;
}

/**
 * Decide whether accumulated usage has crossed a configured ceiling. Pure.
 *
 * The token cap always applies. The cost cap only applies when the model has a
 * known price (`estimateCostUsd` returns a number) — an unpriced model can't be
 * cost-capped, so callers should pair `maxCostUsd` with `maxTotalTokens` for
 * those. Returns `{ exceeded: false }` when neither limit is set.
 */
export function evaluateBudget(
  model: string,
  tokens: TokenUsage,
  limits: BudgetLimits,
): BudgetVerdict {
  return evaluateSpend(estimateCostUsd(model, tokens), tokens, limits);
}

/** `evaluateBudget` for an already-computed cost, e.g. one summed across models. */
export function evaluateSpend(
  costUsd: number | undefined,
  tokens: TokenUsage,
  limits: BudgetLimits,
): BudgetVerdict {
  const total = tokens.input + tokens.output;
  if (limits.maxTotalTokens != null && total >= limits.maxTotalTokens) {
    return { exceeded: true, reason: `token budget reached (${total} ≥ ${limits.maxTotalTokens})` };
  }
  if (limits.maxCostUsd != null && costUsd != null && costUsd >= limits.maxCostUsd) {
    return {
      exceeded: true,
      reason: `cost budget reached (~$${costUsd.toFixed(4)} ≥ $${limits.maxCostUsd})`,
    };
  }
  return { exceeded: false };
}
