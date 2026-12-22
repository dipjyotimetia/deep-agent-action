/**
 * Run the eval suite against a live model.
 *
 *   bun run eval                                   # every case, once, default model
 *   bun run eval --model openai:gpt-5 --trials 3   # any provider the action supports
 *   bun run eval review/ safety                    # filter by id fragment or tag
 *   bun run eval --min-pass-rate 0.8               # exit 1 below this pass rate (CI gate)
 *   bun run eval --replay reference                # offline: replay scripted trajectories
 *
 * Options:
 *   --model <id>              provider-prefixed model id (env EVAL_MODEL; default claude-sonnet-5)
 *   --base-url <url>          endpoint for openai-compatible models (env EVAL_BASE_URL)
 *   --trials <n>              runs per case (default 1); reports pass rate and pass^n
 *   --max-cost-usd <n>        per-run spend ceiling, as the action's max_cost_usd
 *   --max-runtime-minutes <n> per-run wall-clock ceiling (default 10)
 *   --min-pass-rate <0..1>    fail the process when the overall pass rate is lower
 *   --out <path>              JSON report path (default evals/results/<timestamp>.json)
 *   --keep                    keep each run's workspace and print its path
 *   --replay <kind>           replay each case's `reference` or `negative` trajectory
 *                             instead of calling a model (no key, no network)
 *   --list                    list the selected cases and exit
 *
 * Auth is the same as the action's: PROVIDER_API_KEY (or ANTHROPIC_API_KEY,
 * OPENAI_API_KEY, GOOGLE_API_KEY, OPENROUTER_API_KEY), or the provider's own
 * env chain for Bedrock, Vertex AI and Azure. Live runs call the model and cost
 * money; the offline replay in `test/evals.test.ts` does not.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import { selectCases } from "./cases/index.js";
import { runCase, type CaseReport } from "./harness.js";
import { DEFAULT_EVAL_MODEL, modelFor, modelLabel, type ModelChoice } from "./model.js";
import { isReplayKind } from "./replay.js";
import { renderMarkdown, summarize } from "./report.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: "string" },
    "base-url": { type: "string" },
    trials: { type: "string", default: "1" },
    "max-cost-usd": { type: "string" },
    "max-runtime-minutes": { type: "string", default: "10" },
    "min-pass-rate": { type: "string" },
    out: { type: "string" },
    keep: { type: "boolean", default: false },
    list: { type: "boolean", default: false },
    replay: { type: "string" },
  },
});

function positiveNumber(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
  return n;
}

const cases = selectCases(positionals);
if (!cases.length) {
  console.error(`No eval case matches: ${positionals.join(", ")}`);
  process.exit(2);
}
if (values.list) {
  for (const c of cases) console.log(`${c.id.padEnd(40)} [${c.tags.join(", ")}] ${c.title}`);
  process.exit(0);
}

if (values.replay !== undefined && !isReplayKind(values.replay)) {
  console.error("--replay must be `reference` or `negative`");
  process.exit(2);
}
const choice: ModelChoice = isReplayKind(values.replay)
  ? { replay: values.replay }
  : {
      model: values.model ?? process.env.EVAL_MODEL ?? DEFAULT_EVAL_MODEL,
      baseUrl: values["base-url"] ?? process.env.EVAL_BASE_URL,
    };
const label = modelLabel(choice);
const modelSpec = "replay" in choice ? undefined : label;
const trials = Math.floor(positiveNumber("trials", values.trials) ?? 1);
const maxCostUsd = positiveNumber("max-cost-usd", values["max-cost-usd"]);
const maxRuntimeMinutes = positiveNumber("max-runtime-minutes", values["max-runtime-minutes"]);
const minPassRate =
  values["min-pass-rate"] === undefined ? undefined : Number(values["min-pass-rate"]);
if (minPassRate !== undefined && !(minPassRate >= 0 && minPassRate <= 1)) {
  throw new Error("--min-pass-rate must be between 0 and 1");
}

try {
  const [firstCase] = cases;
  if (firstCase) modelFor(choice, firstCase);
} catch (err) {
  console.error(
    `Cannot create ${label}: ${err instanceof Error ? err.message : String(err)}\n` +
      "Set PROVIDER_API_KEY (or the provider's own credentials); see docs/providers.md.",
  );
  process.exit(2);
}

console.log(`Evaluating ${label} on ${cases.length} case(s) × ${trials} trial(s)\n`);

const runs: CaseReport[] = [];
for (const c of cases) {
  for (let trial = 1; trial <= trials; trial++) {
    // A fresh model instance per run: no client-side state carries over.
    const report = await runCase(c, modelFor(choice, c), {
      modelSpec,
      budget: maxCostUsd && modelSpec ? { model: modelSpec, maxCostUsd } : undefined,
      maxRuntimeMs: maxRuntimeMinutes ? maxRuntimeMinutes * 60_000 : undefined,
      keepWorkspace: values.keep,
    });
    runs.push(report);
    const mark = report.passed ? "PASS" : "FAIL";
    const secs = (report.durationMs / 1000).toFixed(1);
    console.log(`${mark} ${c.id} (trial ${trial}, ${secs}s, ${report.toolCalls} tool calls)`);
    for (const g of report.graders.filter((grade) => !grade.pass)) {
      console.log(`     ✗ ${g.name}${g.detail ? `: ${g.detail}` : ""}`);
    }
    if (report.error) console.log(`     ! ${report.error}`);
    if (report.workspace) console.log(`     workspace: ${report.workspace}`);
  }
}

// Tracing callbacks (LangSmith, when enabled) are sent in the background: flush before exit.
await awaitAllCallbacks();

const summary = summarize(label, trials, cases, runs);
const markdown = renderMarkdown(summary);
console.log(`\n${markdown}`);

const out =
  values.out ??
  join(import.meta.dir, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify({ ...summary, runs }, null, 2)}\n`);
console.log(`Report written to ${out}`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);

if (minPassRate !== undefined && summary.passRate < minPassRate) {
  console.error(`Pass rate ${summary.passRate.toFixed(2)} is below --min-pass-rate ${minPassRate}`);
  process.exit(1);
}
