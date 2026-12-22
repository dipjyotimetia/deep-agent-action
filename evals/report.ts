import type { CaseReport } from "./harness.js";
import type { EvalCase } from "./types.js";

/** Aggregate per-case and overall results across trials. Pure, so it is unit-tested. */

export interface CaseSummary {
  id: string;
  tags: string[];
  trials: number;
  passes: number;
  /** passes / trials. */
  passRate: number;
  /** Every trial passed: the reliability a user sees run after run (pass^k). */
  consistent: boolean;
  meanScore: number;
  meanTokens?: number;
  totalCostUsd?: number;
  meanDurationMs: number;
}

export interface EvalSummary {
  model: string;
  trials: number;
  cases: CaseSummary[];
  /** Passing runs over all runs. */
  passRate: number;
  /** Cases that passed every trial, over all cases. */
  consistentRate: number;
  /** Undefined when any run could not be priced. */
  totalCostUsd?: number;
  byTag: Record<string, { runs: number; passes: number }>;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function sumCost(runs: CaseReport[]): number | undefined {
  if (runs.some((r) => r.costUsd === undefined)) return undefined;
  return runs.reduce((a, r) => a + (r.costUsd ?? 0), 0);
}

export function summarize(
  model: string,
  trials: number,
  cases: EvalCase[],
  runs: CaseReport[],
): EvalSummary {
  const perCase = cases.map((c): CaseSummary => {
    const mine = runs.filter((r) => r.id === c.id);
    const passes = mine.filter((r) => r.passed).length;
    const tokens = mine.flatMap((r) => (r.tokens ? [r.tokens.input + r.tokens.output] : []));
    return {
      id: c.id,
      tags: c.tags,
      trials: mine.length,
      passes,
      passRate: mine.length ? passes / mine.length : 0,
      consistent: mine.length > 0 && passes === mine.length,
      meanScore: mean(mine.map((r) => r.score)),
      meanTokens: tokens.length ? Math.round(mean(tokens)) : undefined,
      totalCostUsd: sumCost(mine),
      meanDurationMs: Math.round(mean(mine.map((r) => r.durationMs))),
    };
  });
  const byTag: EvalSummary["byTag"] = {};
  for (const c of cases) {
    const mine = runs.filter((r) => r.id === c.id);
    for (const tag of c.tags) {
      const entry = byTag[tag] ?? { runs: 0, passes: 0 };
      byTag[tag] = entry;
      entry.runs += mine.length;
      entry.passes += mine.filter((r) => r.passed).length;
    }
  }
  return {
    model,
    trials,
    cases: perCase,
    passRate: runs.length ? runs.filter((r) => r.passed).length / runs.length : 0,
    consistentRate: perCase.length
      ? perCase.filter((c) => c.consistent).length / perCase.length
      : 0,
    totalCostUsd: sumCost(runs),
    byTag,
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const usd = (x: number | undefined) => (x === undefined ? "—" : `$${x.toFixed(4)}`);

export function renderMarkdown(s: EvalSummary): string {
  const lines = [
    `## Deep Agent evals: \`${s.model}\``,
    "",
    `Pass rate **${pct(s.passRate)}** · passed every trial (pass^${s.trials}) **${pct(s.consistentRate)}**` +
      ` · cost ${usd(s.totalCostUsd)}`,
    "",
    "| Case | Passed | Score | Tokens (mean) | Cost | Time (mean) |",
    "| --- | --- | --- | --- | --- | --- |",
    ...s.cases.map(
      (c) =>
        `| \`${c.id}\` | ${c.passes}/${c.trials} | ${pct(c.meanScore)} | ` +
        `${c.meanTokens ?? "—"} | ${usd(c.totalCostUsd)} | ${(c.meanDurationMs / 1000).toFixed(1)}s |`,
    ),
    "",
    "| Tag | Pass rate |",
    "| --- | --- |",
    ...Object.entries(s.byTag)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(
        ([tag, t]) => `| ${tag} | ${t.passes}/${t.runs} (${pct(t.runs ? t.passes / t.runs : 0)}) |`,
      ),
    "",
  ];
  return lines.join("\n");
}
