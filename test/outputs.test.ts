import { describe, expect, test } from "bun:test";
import { buildActionOutputs, buildFailureRecord, resolveAuditRecordPath } from "../src/outputs.js";
import { validateResult } from "../scripts/e2e/assert-result.js";
import type { RunRecord } from "../src/types.js";

describe("resolveAuditRecordPath", () => {
  test("uses the invocation-specific path supplied by the composite action", () => {
    expect(
      resolveAuditRecordPath({
        RUNNER_TEMP: "/runner/temp",
        DEEP_AGENT_AUDIT_PATH: "/runner/temp/deep-agent-run-agent_2.json",
      }),
    ).toBe("/runner/temp/deep-agent-run-agent_2.json");
  });

  test("retains a deterministic local fallback", () => {
    expect(resolveAuditRecordPath({ RUNNER_TEMP: "/runner/temp" })).toBe(
      "/runner/temp/deep-agent-run.json",
    );
  });
});

describe("buildFailureRecord", () => {
  test("preserves the Action output contract for failures before agent setup", () => {
    const record = buildFailureRecord("max_total_tokens must be positive", "openai:gpt-4o-mini");

    expect(record.status).toBe("failed");
    expect(record.error).toBe("max_total_tokens must be positive");
    expect(record.model).toBe("openai:gpt-4o-mini");
    expect(validateResult(record).ok).toBe(true);
  });
});

describe("buildActionOutputs", () => {
  test("exposes discrete structured fields for downstream steps", () => {
    const record: RunRecord = {
      status: "success",
      mode: "review",
      model: "anthropic:claude-sonnet-5",
      task: "fix-ci",
      summary: "looks good",
      plan: [],
      toolCalls: [],
      filesChanged: ["src/a.ts", "src/b.ts"],
      commitSha: "abc123",
      tokens: { input: 10, output: 5 },
      costUsd: 0.01,
      findings: [{ path: "src/a.ts", line: 3, body: "nit" }],
    };

    const outputs = buildActionOutputs(record);
    expect(outputs.mode).toBe("review");
    expect(outputs.task).toBe("fix-ci");
    expect(outputs.commit_sha).toBe("abc123");
    expect(outputs.summary).toBe("looks good");
    expect(outputs.files_changed).toBe("src/a.ts\nsrc/b.ts");
    expect(outputs.files_changed_count).toBe("2");
    expect(outputs.tokens_input).toBe("10");
    expect(outputs.tokens_output).toBe("5");
    expect(outputs.cost_usd).toBe("0.01");
    expect(outputs.findings_count).toBe("1");
    expect(JSON.parse(outputs.findings_json as string)).toEqual([
      { path: "src/a.ts", line: 3, body: "nit" },
    ]);
    expect(JSON.parse(outputs.result_json as string).status).toBe("success");
  });
});
