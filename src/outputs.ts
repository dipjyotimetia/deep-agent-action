import * as core from "@actions/core";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STOP_LABELS } from "./github/comments.js";
import type { RunRecord } from "./types.js";

/** Resolve the per-invocation audit path supplied by the composite action. */
export function resolveAuditRecordPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DEEP_AGENT_AUDIT_PATH) return env.DEEP_AGENT_AUDIT_PATH;
  return join(env.RUNNER_TEMP || tmpdir(), "deep-agent-run.json");
}

/** Build a valid output record when orchestration fails before agent setup. */
export function buildFailureRecord(error: string, model: string): RunRecord {
  return {
    status: "failed",
    mode: "noop",
    model: model || "unknown",
    plan: [],
    toolCalls: [],
    filesChanged: [],
    error,
  };
}

/** Build the discrete Action outputs consumers can wire into later steps. */
export function buildActionOutputs(record: RunRecord): Record<string, string> {
  return {
    status: record.status,
    mode: record.mode,
    task: record.task ?? "",
    pr_url: record.prUrl ?? "",
    branch: record.branch ?? "",
    commit_sha: record.commitSha ?? "",
    summary: record.summary ?? "",
    files_changed: record.filesChanged.join("\n"),
    files_changed_count: String(record.filesChanged.length),
    cost_usd: record.costUsd != null ? String(record.costUsd) : "",
    tokens_input: record.tokens ? String(record.tokens.input) : "",
    tokens_output: record.tokens ? String(record.tokens.output) : "",
    findings_count: String(record.findings?.length ?? 0),
    findings_json: JSON.stringify(record.findings ?? []),
    budget_stopped: record.stopReason === "budget" ? "true" : "false",
    timed_out: record.stopReason === "timeout" ? "true" : "false",
    stalled: record.stopReason === "stalled" ? "true" : "false",
    cancelled: record.stopReason === "cancelled" ? "true" : "false",
    result_json: JSON.stringify(record),
  };
}

/** Emit Action outputs, a run summary, and the retained audit record file. */
export async function emitOutputs(record: RunRecord): Promise<void> {
  for (const [name, value] of Object.entries(buildActionOutputs(record))) {
    core.setOutput(name, value);
  }

  await writeSummary(record);
  writeAuditRecord(record);
}

async function writeSummary(record: RunRecord): Promise<void> {
  try {
    const s = core.summary.addHeading(`Deep Agent — ${record.status}`, 2);
    if (record.instruction) s.addRaw(`**Request:** ${record.instruction}\n`, true);
    s.addRaw(`**Model:** \`${record.model}\`\n`, true);
    if (record.plan.length) {
      s.addHeading("Plan", 3);
      s.addList(record.plan.map((t) => `${t.status === "completed" ? "[x]" : "[ ]"} ${t.content}`));
    }
    if (record.filesChanged.length) {
      s.addRaw(`**Files changed:** ${record.filesChanged.length}\n`, true);
    }
    if (record.prUrl) s.addLink("Pull request", record.prUrl);
    if (record.tokens && (record.tokens.input || record.tokens.output)) {
      const cost = record.costUsd != null ? ` (~$${record.costUsd.toFixed(4)})` : "";
      const cached = record.tokens.cacheRead ? ` (${record.tokens.cacheRead} from cache)` : "";
      s.addRaw(
        `**Tokens:** ${record.tokens.input} in${cached} / ${record.tokens.output} out${cost}\n`,
        true,
      );
    }
    if (record.stopReason) {
      const why =
        record.stopReason === "cancelled"
          ? "the workflow run was cancelled"
          : `at the configured ${STOP_LABELS[record.stopReason]}`;
      s.addRaw(`**Stopped early:** ${why}; partial work opened for review.\n`, true);
    }
    if (record.stopDetail) s.addRaw(`**Stop detail:** ${record.stopDetail}\n`, true);
    if (record.error) s.addRaw(`**Error:** ${record.error}\n`, true);
    await s.write();
  } catch {
    // Summary is best-effort.
  }
}

// Write the run record to RUNNER_TEMP for the action's `actions/upload-artifact`
// step to publish as the `deep-agent-run` artifact. The upload can't happen
// in-process: ACTIONS_RUNTIME_TOKEN isn't exposed to composite `run:` steps, so
// only a JS action step (upload-artifact) can authenticate to the artifact API.
function writeAuditRecord(record: RunRecord): void {
  try {
    writeFileSync(resolveAuditRecordPath(), JSON.stringify(record, null, 2), "utf8");
  } catch {
    // Best-effort; never fail the run over the audit record file.
  }
}
