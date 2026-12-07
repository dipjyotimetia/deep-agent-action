import { describe, expect, test } from "bun:test";
import { parseTask, withTaskSystemPrompt, TASK_IDS } from "../src/modes/tasks.js";

describe("parseTask", () => {
  test("returns undefined when unset", () => {
    expect(parseTask(undefined)).toBeUndefined();
    expect(parseTask("")).toBeUndefined();
    expect(parseTask("  ")).toBeUndefined();
  });

  test("accepts every known preset id case-insensitively", () => {
    for (const id of TASK_IDS) {
      const preset = parseTask(id.toUpperCase());
      expect(preset?.id).toBe(id);
      expect(preset?.defaultInstruction.length).toBeGreaterThan(20);
      expect(preset?.systemPromptSuffix).toContain(`## Task: ${id}`);
    }
  });

  test("rejects unknown ids loudly", () => {
    expect(() => parseTask("refactor-everything")).toThrow(/Unknown task/);
  });
});

describe("withTaskSystemPrompt", () => {
  test("leaves the base prompt alone when no task is set", () => {
    expect(withTaskSystemPrompt("base")).toBe("base");
  });

  test("appends the task suffix", () => {
    const task = parseTask("docs")!;
    const out = withTaskSystemPrompt("base", task);
    expect(out.startsWith("base\n\n")).toBe(true);
    expect(out).toContain("## Task: docs");
  });
});
