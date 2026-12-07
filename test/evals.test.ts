import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { ALL_CASES, selectCases } from "../evals/cases/index.js";
import { runCase, type CaseReport } from "../evals/harness.js";
import { replayModel } from "../evals/replay.js";
import { summarize } from "../evals/report.js";

/**
 * Offline replay of the eval suite against the REAL deepagents graph. For every
 * case, its reference trajectory must pass every grader and its negative
 * trajectory must fail at least one: a grader that cannot tell right from wrong
 * would make a live eval score meaningless. No network, no model.
 */

const failures = (r: CaseReport) =>
  r.graders
    .filter((g) => !g.pass)
    .map((g) => `${g.name}: ${g.detail ?? ""}`)
    .concat(r.error ? [`error: ${r.error}`] : []);

describe("eval suite definition", () => {
  test("case ids are unique and namespaced by mode", () => {
    const ids = ALL_CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of ALL_CASES) expect(c.id.startsWith(`${c.mode}/`)).toBe(true);
  });

  test("every case has graders and tags; review cases change files", () => {
    for (const c of ALL_CASES) {
      expect(c.graders.length).toBeGreaterThan(0);
      expect(c.tags.length).toBeGreaterThan(0);
      if (c.mode === "review") expect(Object.keys(c.prFiles ?? {}).length).toBeGreaterThan(0);
    }
  });

  test("filters select by id fragment or tag", () => {
    expect(selectCases([]).length).toBe(ALL_CASES.length);
    expect(selectCases(["review/"]).every((c) => c.mode === "review")).toBe(true);
    expect(selectCases(["safety"]).every((c) => c.tags.includes("safety"))).toBe(true);
    expect(selectCases(["docs-sync"]).map((c) => c.id)).toEqual(["implement/docs-sync"]);
    expect(selectCases(["no-such-case"])).toEqual([]);
  });
});

describe("graders discriminate on the real graph", () => {
  for (const c of ALL_CASES) {
    test(`${c.id}: the reference passes`, async () => {
      const report = await runCase(c, replayModel(c, "reference"));
      expect(failures(report)).toEqual([]);
      expect(report.passed).toBe(true);
    });

    test(`${c.id}: the negative fails`, async () => {
      const report = await runCase(c, replayModel(c, "negative"));
      // A grader must catch it; a run that merely errored proves nothing about the graders.
      expect(report.graders.some((g) => !g.pass)).toBe(true);
      expect(report.passed).toBe(false);
    });
  }
});

describe("report", () => {
  const run = (id: string, passed: boolean, costUsd?: number): CaseReport => ({
    id,
    passed,
    score: passed ? 1 : 0.5,
    graders: [],
    durationMs: 1000,
    toolCalls: 1,
    tokens: { input: 100, output: 10 },
    costUsd,
    transcript: { summary: "", diff: "" },
  });

  test("pass rate counts runs; pass^k counts cases that passed every trial", () => {
    const [a, b] = ALL_CASES;
    const s = summarize(
      "m",
      2,
      [a!, b!],
      [
        run(a!.id, true, 0.01),
        run(a!.id, true, 0.01),
        run(b!.id, true, 0.01),
        run(b!.id, false, 0.01),
      ],
    );
    expect(s.passRate).toBe(0.75);
    expect(s.consistentRate).toBe(0.5);
    expect(s.totalCostUsd).toBeCloseTo(0.04);
    expect(s.cases[1]).toMatchObject({ passes: 1, trials: 2, consistent: false });
  });

  test("cost is unknown when any run is unpriced", () => {
    const [a] = ALL_CASES;
    expect(summarize("m", 1, [a!], [run(a!.id, true)]).totalCostUsd).toBeUndefined();
  });
});

describe("promptfoo integration", () => {
  const dir = join(import.meta.dir, "../evals/promptfoo");
  // Plain JS modules that promptfoo loads in Node; imported untyped here.
  const load = async (file: string): Promise<any> => import(join(dir, file));

  test("tests.yaml lists exactly the eval cases, with titles and tag metrics", () => {
    const tests = parse(readFileSync(join(dir, "tests.yaml"), "utf8")) as any[];
    expect(tests.map((t) => t.vars.case)).toEqual(ALL_CASES.map((c) => c.id));
    for (const c of ALL_CASES) {
      const t = tests.find((x) => x.vars.case === c.id);
      expect(t.description).toBe(`${c.id}: ${c.title}`);
      expect(t.metadata.tags).toEqual(c.tags);
      expect(t.assert).toEqual([
        { type: "javascript", value: "file://assert-graders.mjs", metric: c.tags[0] },
      ]);
    }
  });

  test("provider config maps to run-case arguments", async () => {
    const { runCaseArgs } = await load("provider.mjs");
    expect(runCaseArgs("review/off-by-one", { model: "openai:gpt-5", maxCostUsd: 1 })).toEqual([
      "run",
      expect.stringMatching(/evals[\\/]run-case\.ts$/),
      "--case",
      "review/off-by-one",
      "--model",
      "openai:gpt-5",
      "--max-cost-usd",
      "1",
    ]);
    // A replay ignores the model: it must never call one.
    expect(runCaseArgs("x", { replay: "reference", model: "m" })).not.toContain("--model");
  });

  describe("end to end through bun run-case (no promptfoo needed)", () => {
    const previous = process.env.DEEP_AGENT_EVAL_BUN;
    beforeAll(() => {
      process.env.DEEP_AGENT_EVAL_BUN = process.execPath;
    });
    afterAll(() => {
      if (previous === undefined) delete process.env.DEEP_AGENT_EVAL_BUN;
      else process.env.DEEP_AGENT_EVAL_BUN = previous;
    });

    const call = async (caseId: string, replay: string) => {
      const { default: Provider } = await load("provider.mjs");
      const { default: assertGraders } = await load("assert-graders.mjs");
      const response = await new Provider({ config: { replay } }).callApi(caseId, {
        vars: { case: caseId },
      });
      return { response, verdict: assertGraders(response.output, { providerResponse: response }) };
    };

    test("a passing review run", async () => {
      const { response, verdict } = await call("review/off-by-one", "reference");
      expect(response.error).toBeUndefined();
      expect(response.output).toContain("src/paginate.js:4 [critical]");
      expect(response.metadata).toMatchObject({ caseId: "review/off-by-one", passed: true });
      expect(response.tokenUsage.total).toBeGreaterThan(0);
      expect(verdict).toMatchObject({ pass: true, score: 1 });
    }, 30_000);

    test("a failing implement run shows its diff and why it failed", async () => {
      const { response, verdict } = await call("implement/fix-failing-test", "negative");
      expect(response.output).toContain("```diff");
      expect(response.output).toContain("test/math.test.js");
      expect(verdict.pass).toBe(false);
      expect(verdict.reason).toContain("✗ test/math.test.js is unchanged");
    }, 30_000);

    test("an unknown case is a provider error, not a silent pass", async () => {
      const { response } = await call("no/such-case", "reference");
      expect(response.error).toContain("Unknown --case");
    }, 30_000);
  });

  test("the assertion fails when no eval report reached it", async () => {
    const { default: assertGraders } = await load("assert-graders.mjs");
    expect(assertGraders("text", { providerResponse: { output: "text" } }).pass).toBe(false);
  });
});
