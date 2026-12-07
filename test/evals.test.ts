import { describe, expect, test } from "bun:test";
import { ALL_CASES, selectCases } from "../evals/cases/index.js";
import { runCase, type CaseReport } from "../evals/harness.js";
import { summarize } from "../evals/report.js";
import type { Trajectory } from "../evals/types.js";
import { ScriptedModel, toolCall, type ScriptStep } from "./scriptedModel.js";

/**
 * Offline replay of the eval suite against the REAL deepagents graph. For every
 * case, its reference trajectory must pass every grader and its negative
 * trajectory must fail at least one: a grader that cannot tell right from wrong
 * would make a live eval score meaningless. No network, no model.
 */

function script(t: Trajectory): ScriptStep[] {
  const steps: ScriptStep[] = t.toolCalls.map(
    (call, i) => () => toolCall(call.name, call.args, `call${i}`),
  );
  if (t.review) {
    const review = t.review;
    steps.push((tools) => {
      const name = tools.find((n) => n.startsWith("extract"));
      if (!name) throw new Error(`No structured-response tool in: ${tools.join(", ")}`);
      return toolCall(name, review as unknown as Record<string, unknown>, "submit");
    });
  }
  return steps;
}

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
      const report = await runCase(c, new ScriptedModel(script(c.reference)));
      expect(failures(report)).toEqual([]);
      expect(report.passed).toBe(true);
    });

    test(`${c.id}: the negative fails`, async () => {
      const report = await runCase(c, new ScriptedModel(script(c.negative ?? { toolCalls: [] })));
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
