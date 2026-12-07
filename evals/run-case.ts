/**
 * Run ONE eval case and print its report as JSON on stdout. This is the entry
 * point external eval tools call (see evals/promptfoo/provider.mjs): they own
 * orchestration, repeats and comparison; this owns the agent run and grading.
 *
 *   bun run evals/run-case.ts --case implement/docs-sync --model openai:gpt-5
 *   bun run evals/run-case.ts --case review/off-by-one --replay reference
 *
 * Options: --case <id> (required), --model <id>, --base-url <url>,
 * --replay reference|negative, --max-cost-usd <n>, --max-runtime-minutes <n>.
 *
 * stdout carries exactly one JSON document; everything else goes to stderr.
 * Exit 0 whenever a report was produced, pass or fail; 2 on a usage error.
 */
import { parseArgs } from "node:util";
import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import { ALL_CASES } from "./cases/index.js";
import { runCase } from "./harness.js";
import { DEFAULT_EVAL_MODEL, modelFor, modelLabel, type ModelChoice } from "./model.js";
import { isReplayKind } from "./replay.js";

// Libraries may log; keep stdout for the report alone.
const writeStdout = process.stdout.write.bind(process.stdout);
console.log = console.error;
console.info = console.error;

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function positive(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be a positive number`);
  return n;
}

const { values } = parseArgs({
  options: {
    case: { type: "string" },
    model: { type: "string" },
    "base-url": { type: "string" },
    replay: { type: "string" },
    "max-cost-usd": { type: "string" },
    "max-runtime-minutes": { type: "string", default: "10" },
  },
});

const evalCase = ALL_CASES.find((c) => c.id === values.case);
if (!evalCase) {
  fail(
    `Unknown --case ${values.case ?? "(none)"}. Known: ${ALL_CASES.map((c) => c.id).join(", ")}`,
  );
}
if (values.replay !== undefined && !isReplayKind(values.replay)) {
  fail("--replay must be `reference` or `negative`");
}

const choice: ModelChoice = isReplayKind(values.replay)
  ? { replay: values.replay }
  : {
      model: values.model || process.env.EVAL_MODEL || DEFAULT_EVAL_MODEL,
      baseUrl: values["base-url"] || process.env.EVAL_BASE_URL,
    };
const label = modelLabel(choice);
const modelSpec = "replay" in choice ? undefined : label;
const maxCostUsd = positive("max-cost-usd", values["max-cost-usd"]);
const maxRuntimeMinutes = positive("max-runtime-minutes", values["max-runtime-minutes"]);

let model: ReturnType<typeof modelFor>;
try {
  model = modelFor(choice, evalCase);
} catch (err) {
  fail(`Cannot create ${label}: ${err instanceof Error ? err.message : String(err)}`);
}

const report = await runCase(evalCase, model, {
  modelSpec,
  budget: maxCostUsd && modelSpec ? { model: modelSpec, maxCostUsd } : undefined,
  maxRuntimeMs: maxRuntimeMinutes ? maxRuntimeMinutes * 60_000 : undefined,
});
// Tracing callbacks (LangSmith, when enabled) are sent in the background: flush before exit.
await awaitAllCallbacks();
writeStdout(`${JSON.stringify({ model: label, ...report })}\n`);
