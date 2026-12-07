// @ts-check
/**
 * promptfoo provider for the Deep Agent eval suite.
 *
 * promptfoo runs in Node; the agent harness runs in Bun. Each call runs ONE eval
 * case through `bun run evals/run-case.ts`, which drives the real agent assembly
 * in a fresh fixture repository, grades it, and prints a JSON report. This
 * provider turns that report into a promptfoo response:
 *
 *   output     the agent's final summary plus its diff (implement) or review
 *              (review), so promptfoo's model-graded assertions can judge it
 *   metadata   the deterministic grader results, read by assert-graders.mjs
 *   tokenUsage / cost   from the run, so promptfoo's tables show spend
 *
 * The prompt (or `vars.case`) is the case id. Provider `config`:
 *   model              model id as the action takes it (default claude-sonnet-5)
 *   baseUrl            endpoint for openai-compatible models
 *   replay             "reference" | "negative": replay a scripted trajectory, no model
 *   maxCostUsd         per-run spend ceiling
 *   maxRuntimeMinutes  per-run wall-clock ceiling (default 10)
 *
 * Set DEEP_AGENT_EVAL_BUN to the bun executable if it is not on PATH.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUN_CASE = fileURLToPath(new URL("../run-case.ts", import.meta.url));

/** Render a run report as the text promptfoo shows and model-graded assertions read. */
export function formatOutput(report) {
  const parts = [];
  const review = report.transcript?.review;
  if (review) {
    parts.push(`Review summary: ${review.summary || "(none)"}`);
    parts.push(
      review.findings.length
        ? [
            "Findings:",
            ...review.findings.map(
              (f) => `- ${f.path}:${f.line} [${f.severity ?? "unrated"}] ${f.body}`,
            ),
          ].join("\n")
        : "Findings: none",
    );
  } else {
    parts.push(`Agent summary:\n${report.transcript?.summary || "(none)"}`);
    const diff = report.transcript?.diff ?? "";
    parts.push(diff.trim() ? `Changes:\n\`\`\`diff\n${diff.trimEnd()}\n\`\`\`` : "Changes: none");
  }
  if (report.stopped) parts.push(`Run stopped early: ${report.stopped}`);
  if (report.error) parts.push(`Run error: ${report.error}`);
  return parts.join("\n\n");
}

/** Map a run report to a promptfoo ProviderResponse. */
export function toProviderResponse(report) {
  const input = report.tokens?.input ?? 0;
  const output = report.tokens?.output ?? 0;
  return {
    output: formatOutput(report),
    tokenUsage: report.tokens
      ? { prompt: input, completion: output, total: input + output, numRequests: 1 }
      : undefined,
    cost: report.costUsd,
    metadata: {
      caseId: report.id,
      model: report.model,
      passed: report.passed,
      score: report.score,
      graders: report.graders,
      stopped: report.stopped,
      error: report.error,
      toolCalls: report.toolCalls,
      durationMs: report.durationMs,
    },
  };
}

/** Command-line arguments for run-case.ts from the provider config. */
export function runCaseArgs(caseId, config = {}) {
  const args = ["run", RUN_CASE, "--case", caseId];
  if (config.replay) args.push("--replay", String(config.replay));
  else if (config.model) args.push("--model", String(config.model));
  if (config.baseUrl) args.push("--base-url", String(config.baseUrl));
  if (config.maxCostUsd != null) args.push("--max-cost-usd", String(config.maxCostUsd));
  if (config.maxRuntimeMinutes != null) {
    args.push("--max-runtime-minutes", String(config.maxRuntimeMinutes));
  }
  return args;
}

function runBun(args) {
  return new Promise((resolve) => {
    const child = spawn(process.env.DEEP_AGENT_EVAL_BUN || "bun", args, {
      cwd: REPO_ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => resolve({ code: -1, stdout, stderr: String(err) }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export default class DeepAgentEvalProvider {
  constructor(options = {}) {
    this.config = options.config ?? {};
    this.label = options.label;
  }

  id() {
    return `deep-agent:${this.config.replay ? `replay:${this.config.replay}` : (this.config.model ?? "default")}`;
  }

  async callApi(prompt, context) {
    const caseId = String(context?.vars?.case ?? prompt).trim();
    const { code, stdout, stderr } = await runBun(runCaseArgs(caseId, this.config));
    const tail = stderr.trim().split("\n").slice(-20).join("\n");
    if (code !== 0) return { error: `run-case exited ${code}: ${tail}` };
    try {
      return toProviderResponse(JSON.parse(stdout));
    } catch {
      return { error: `run-case printed no JSON report: ${tail || stdout.slice(0, 500)}` };
    }
  }
}
