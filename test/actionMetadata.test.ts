import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

type Step = {
  name?: string;
  run?: string;
  env?: Record<string, string>;
  uses?: string;
  with?: Record<string, unknown>;
  "continue-on-error"?: boolean;
};

function workflow(path: string): Record<string, unknown> {
  return parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function jobSteps(doc: Record<string, unknown>, job: string): Step[] {
  const jobs = doc.jobs as Record<string, { steps?: Step[] }>;
  return jobs[job]?.steps ?? [];
}

describe("composite action metadata", () => {
  const metadata = workflow("action.yml") as {
    runs: { steps: Step[] };
    inputs: Record<string, { default?: string }>;
    outputs: Record<string, { value?: string }>;
  };
  const steps = metadata.runs.steps;

  test("installs the production dependency graph from the committed lockfile", () => {
    const install = steps.find((step) => step.name === "Install action dependencies");
    expect(install?.run).toBe("bun install --production --frozen-lockfile");
  });

  test("isolates audit files and artifacts per action invocation", () => {
    const initialize = steps.find((step) => step.name === "Initialize audit record");
    const run = steps.find((step) => step.name === "Run Deep Agent");
    const upload = steps.find((step) => step.name === "Upload audit record");

    expect(initialize?.run).toContain("crypto.randomUUID()");
    expect(metadata.outputs.audit_artifact!.value).toBe("${{ steps.audit.outputs.artifact_name }}");
    expect(run?.env?.DEEP_AGENT_AUDIT_PATH).toBe("${{ steps.audit.outputs.audit_path }}");
    expect(run?.env?.DEEP_AGENT_INVOCATION_ID).toBe("${{ steps.audit.outputs.audit_id }}");
    expect(upload?.with?.name).toBe("${{ steps.audit.outputs.artifact_name }}");
    expect(upload?.with?.path).toBe("${{ steps.audit.outputs.audit_path }}");
    expect(upload?.with?.overwrite).toBeUndefined();
  });

  test("exposes and forwards the stalled-loop guard", () => {
    const run = steps.find((step) => step.name === "Run Deep Agent");

    expect(metadata.inputs.max_repeated_tool_calls!.default).toBe("8");
    expect(run?.env?.INPUT_MAX_REPEATED_TOOL_CALLS).toBe("${{ inputs.max_repeated_tool_calls }}");
    expect(metadata.outputs.stalled!.value).toBe("${{ steps.agent.outputs.stalled }}");
  });

  test("defaults landing to approval and forwards protected paths", () => {
    const run = steps.find((step) => step.name === "Run Deep Agent");

    expect(metadata.inputs.require_push_approval!.default).toBe("true");
    expect(metadata.inputs.protected_paths).toBeDefined();
    expect(run?.env?.INPUT_PROTECTED_PATHS).toBe("${{ inputs.protected_paths }}");
  });

  test("defaults to Claude Sonnet 5", () => {
    expect(metadata.inputs.model!.default).toBe("claude-sonnet-5");
  });

  test("exposes the engine input, defaulting to deepagents", () => {
    const run = steps.find((step) => step.name === "Run Deep Agent");
    expect(metadata.inputs.engine!.default).toBe("deepagents");
    expect(run?.env?.INPUT_ENGINE).toBe("${{ inputs.engine }}");
  });

  test("does not advertise inert bridge, HITL, or global review-mutation controls", () => {
    const run = steps.find((step) => step.name === "Run Deep Agent");

    for (const input of [
      "execution_mode",
      "langgraph_url",
      "assistant_id",
      "interrupt_on",
      "apply_suggestions",
    ]) {
      expect(metadata.inputs[input]).toBeUndefined();
    }
    expect(metadata.outputs.interrupted).toBeUndefined();
    expect(run?.env?.INPUT_INTERRUPT_ON).toBeUndefined();
    expect(run?.env?.INPUT_APPLY_SUGGESTIONS).toBeUndefined();
  });

  test("sandboxes automatically once an image is set, and forwards every sandbox input", () => {
    const run = steps.find((step) => step.name === "Run Deep Agent");

    expect(metadata.inputs.shell_sandbox!.default).toBe("auto");
    for (const name of [
      "shell_sandbox",
      "shell_sandbox_image",
      "shell_sandbox_network",
      "mcp_sandbox_network",
    ]) {
      expect(metadata.inputs[name]).toBeDefined();
      expect(run?.env?.[`INPUT_${name.toUpperCase()}`]).toBe(`\${{ inputs.${name} }}`);
    }
  });

  test("exposes and forwards specialist subagent configuration", () => {
    const run = steps.find((step) => step.name === "Run Deep Agent");

    expect(metadata.inputs.subagents).toBeDefined();
    expect(run?.env?.INPUT_SUBAGENTS).toBe("${{ inputs.subagents }}");
  });

  test("exposes and forwards ready-made tasks, fallback model, and automation actors", () => {
    const run = steps.find((step) => step.name === "Run Deep Agent");

    expect(metadata.inputs.task).toBeDefined();
    expect(metadata.inputs.auto_review_on).toBeDefined();
    expect(metadata.inputs.fallback_model).toBeDefined();
    expect(metadata.inputs.allow_automation_actors!.default).toBe("false");
    expect(run?.env?.INPUT_TASK).toBe("${{ inputs.task }}");
    expect(run?.env?.INPUT_AUTO_REVIEW_ON).toBe("${{ inputs.auto_review_on }}");
    expect(run?.env?.INPUT_FALLBACK_MODEL).toBe("${{ inputs.fallback_model }}");
    expect(run?.env?.INPUT_ALLOW_AUTOMATION_ACTORS).toBe("${{ inputs.allow_automation_actors }}");
    expect(metadata.outputs.mode!.value).toBe("${{ steps.agent.outputs.mode }}");
    expect(metadata.outputs.commit_sha!.value).toBe("${{ steps.agent.outputs.commit_sha }}");
    expect(metadata.outputs.files_changed_count!.value).toBe(
      "${{ steps.agent.outputs.files_changed_count }}",
    );
    expect(metadata.outputs.findings_json!.value).toBe("${{ steps.agent.outputs.findings_json }}");
  });

  test("exposes and forwards the opt-in triage lifecycle controls", () => {
    const run = steps.find((step) => step.name === "Run Deep Agent");

    expect(metadata.inputs.triage_label_needs_maintainer!.default).toBe("triage: needs maintainer");
    expect(metadata.inputs.triage_max_failed_attempts!.default).toBe("3");
    expect(run?.env?.INPUT_TRIAGE_RUN_LABEL).toBe("${{ inputs.triage_run_label }}");
    expect(run?.env?.INPUT_TRIAGE_BOT_LOGINS).toBe("${{ inputs.triage_bot_logins }}");
  });
});

describe("repository CI metadata", () => {
  const ci = workflow(".github/workflows/ci.yml");
  const steps = jobSteps(ci, "build");

  test("audits dependencies", () => {
    expect(steps.some((step) => step.run === "bun audit")).toBe(true);
  });

  test("runs biome lint in CI", () => {
    expect(steps.some((step) => step.run === "bun run lint")).toBe(true);
    expect(readFileSync("package.json", "utf8")).toContain('"lint": "biome lint');
  });

  test("every workflow tests on the Bun version the action ships", () => {
    const action = workflow("action.yml") as { runs: { steps: Step[] } };
    const shipped = action.runs.steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"))
      ?.with?.["bun-version"];
    expect(shipped).toBeDefined();

    for (const file of [
      ".github/workflows/ci.yml",
      ".github/workflows/e2e.yml",
      ".github/workflows/e2e-live-orchestrator.yml",
    ]) {
      const text = readFileSync(file, "utf8");
      const pins = [...text.matchAll(/(?:bun-version|BUN_VERSION):\s*"([^"]+)"/g)].map((m) => m[1]);
      expect(pins.length).toBeGreaterThan(0);
      for (const pin of pins) expect(pin).toBe(shipped as string);
    }
  });

  test("pins third-party actions to full commit SHAs", () => {
    const floating = /uses:\s*(actions|oven-sh|softprops)\/[A-Za-z0-9._-]+@v\d+\b/;
    for (const file of [
      "action.yml",
      ".github/workflows/ci.yml",
      ".github/workflows/self-test.yml",
      ".github/workflows/release.yml",
      ".github/workflows/demo.yml",
      ".github/workflows/e2e.yml",
      ".github/workflows/e2e-live-events.yml",
      ".github/workflows/e2e-live-orchestrator.yml",
      ".github/workflows/publish-creator.yml",
    ]) {
      const text = readFileSync(file, "utf8");
      expect(floating.test(text), `${file} still uses a floating action tag`).toBe(false);
      for (const match of text.matchAll(/uses:\s*((?:actions|oven-sh|softprops)\/\S+)/g)) {
        const uses = match[1]!;
        expect(
          /@[0-9a-f]{40}(?:\s+#\s*v[\w.-]+)?$/.test(uses),
          `${file}: ${uses} is not SHA-pinned`,
        ).toBe(true);
      }
    }
  });
});

describe("dispatch E2E metadata", () => {
  const e2e = workflow(".github/workflows/e2e.yml");
  const steps = jobSteps(e2e, "implement");

  test("downloads the audit artifact name emitted by the action invocation", () => {
    const download = steps.find((step) => step.name === "Download audit artifact");
    const validate = steps.find((step) => step.name === "Validate audit artifact");

    expect(download?.with?.name).toBe("${{ steps.agent.outputs.audit_artifact }}");
    // Passed through env, not interpolated into the script (no expressions in `run:`).
    expect(validate?.env?.AUDIT_ARTIFACT).toBe("${{ steps.agent.outputs.audit_artifact }}");
    expect(validate?.run).toContain('"./artifact/${AUDIT_ARTIFACT}.json"');
    expect(validate?.run).not.toContain("${{");
  });

  test("exercises protected-path refusal against the shipped action", () => {
    const jobs = e2e.jobs as Record<string, { steps?: Step[] }>;
    const protectedPath = jobs["protected-path"];
    const steps = protectedPath?.steps ?? [];
    const run = steps.find((step) => step.name === "Attempt protected guidance change");
    const assertion = steps.find((step) => step.name === "Assert protected-path refusal");

    expect(run?.["continue-on-error"]).toBe(true);
    expect(run?.with?.prompt).toContain(".deepagents/E2E_PROTECTED.md");
    expect(assertion?.run).toContain("Refusing to publish protected paths");
  });
});
