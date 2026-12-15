import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { parseEngine } from "../src/config.js";
import { LocalShellRunner } from "../src/agent/shellExec.js";
import { buildShellEnv } from "../src/agent/env.js";
import { DEFAULT_ALLOWED_COMMANDS, DEFAULT_DENIED_COMMANDS } from "../src/config.js";
import { createDeepAgentsEngine, resolveModel } from "../src/engine/deepagents.js";
import { DEFAULT_ENGINE, ENGINE_IDS, type EngineRunOptions } from "../src/engine/types.js";
import type { Config, ToolCallRecord } from "../src/types.js";
import { ScriptedModel, toolCall, type ScriptStep } from "./scriptedModel.js";

/**
 * The engine contract, exercised through `AgentEngine` against the REAL
 * deepagents graph. A second engine should pass the same behavioral checks.
 */

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "da-engine-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  writeFileSync(join(root, "a.txt"), "x\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return root;
}

const config = {
  engine: "deepagents",
  model: "anthropic:claude-sonnet-5",
  allowedCommands: DEFAULT_ALLOWED_COMMANDS,
  deniedCommands: DEFAULT_DENIED_COMMANDS,
  shellTimeoutSeconds: 5,
} as unknown as Config;

const options: EngineRunOptions = {
  threadId: "acme/widgets#1",
  debounceMs: 0,
  recursionLimit: 200,
};

function engineWith(script: ScriptStep[]) {
  const model = new ScriptedModel(script);
  const engine = createDeepAgentsEngine({
    config,
    model,
    modelSpec: config.model,
    modelFor: () => new ScriptedModel([]),
  });
  return { model, engine };
}

function task(rootDir: string, toolCallRecord: ToolCallRecord[] = []) {
  return {
    rootDir,
    systemPrompt: "SYSTEM_SENTINEL",
    userMessage: "USER_SENTINEL",
    toolCallRecord,
    trustRepoGuidance: true,
    artifactDir: mkdtempSync(join(tmpdir(), "da-engine-artifacts-")),
  };
}

function shell(rootDir: string) {
  return new LocalShellRunner({
    cwd: rootDir,
    env: buildShellEnv(),
    timeoutSeconds: 5,
    maxOutputBytes: 10_000,
  });
}

describe("engine selection", () => {
  test("defaults to deepagents and accepts registered ids in any case", () => {
    expect(DEFAULT_ENGINE).toBe("deepagents");
    expect(parseEngine(undefined)).toBe("deepagents");
    expect(parseEngine("")).toBe("deepagents");
    expect(parseEngine(" DeepAgents ")).toBe("deepagents");
    for (const id of ENGINE_IDS) expect(parseEngine(id)).toBe(id);
  });

  test("refuses an unknown engine instead of silently running the default", () => {
    expect(() => parseEngine("claude-agent-sdk")).toThrow(
      'Unknown engine "claude-agent-sdk". Supported engines: deepagents.',
    );
  });
});

describe("model fallback", () => {
  test("uses the primary model when it builds", () => {
    const built: string[] = [];
    const result = resolveModel({ model: "a:one", fallbackModel: "b:two" }, (spec) => {
      built.push(spec);
      return new ScriptedModel([]);
    });
    expect(result.modelSpec).toBe("a:one");
    expect(built).toEqual(["a:one"]);
  });

  test("falls back once and reports the model actually in use", () => {
    const result = resolveModel({ model: "a:one", fallbackModel: "b:two" }, (spec) => {
      if (spec === "a:one") throw new Error("bad id");
      return new ScriptedModel([]);
    });
    expect(result.modelSpec).toBe("b:two");
  });

  test("without a fallback the construction error surfaces", () => {
    expect(() =>
      resolveModel({ model: "a:one" }, () => {
        throw new Error("bad id");
      }),
    ).toThrow("bad id");
  });
});

describe("deepagents engine contract", () => {
  test("implement: prompts reach the model, the shell goes through the runner, edits land in the checkout", async () => {
    const root = repo();
    const record: ToolCallRecord[] = [];
    const runner = shell(root);
    const { model, engine } = engineWith([
      () => toolCall("write_todos", { todos: [{ content: "edit", status: "in_progress" }] }, "t"),
      () => toolCall("write_file", { file_path: "/b.txt", content: "new\n" }, "w"),
      () => toolCall("execute", { command: "ls" }, "e"),
    ]);
    const result = await engine.implement({ ...task(root, record), shellRunner: runner }, options);
    await runner.terminateAll();

    expect(model.seenPrompts[0]).toContain("SYSTEM_SENTINEL");
    expect(model.seenPrompts[0]).toContain("USER_SENTINEL");
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("new\n");
    expect(record).toEqual([expect.objectContaining({ name: "execute", args: { command: "ls" } })]);
    expect(result.plan).toEqual([{ content: "edit", status: "in_progress" }]);
    expect(result.tokens.input).toBeGreaterThan(0);
    expect(result.activities.map((a) => a.name)).toEqual(
      expect.arrayContaining(["write_todos", "write_file", "execute"]),
    );
  });

  test("implement: a resume plan seeds the run's plan", async () => {
    const root = repo();
    const runner = shell(root);
    const { engine } = engineWith([]);
    const result = await engine.implement(
      {
        ...task(root),
        shellRunner: runner,
        resumePlan: [{ content: "left over", status: "pending" }],
      },
      options,
    );
    await runner.terminateAll();
    expect(result.plan).toEqual([{ content: "left over", status: "pending" }]);
  });

  test("review: read-only, and returns the structured response", async () => {
    const root = repo();
    const response = {
      summary: "one issue",
      findings: [{ path: "a.txt", line: 1, body: "typo", severity: "warning" }],
    };
    const { model, engine } = engineWith([
      (tools) => {
        const name = tools.find((t) => t.startsWith("extract"));
        if (!name) throw new Error(`No structured-response tool in: ${tools.join(", ")}`);
        return toolCall(name, response, "submit");
      },
    ]);
    const result = await engine.review(task(root), options);

    for (const banned of ["write_file", "edit_file", "delete", "execute"]) {
      expect(model.seenTools[0]).not.toContain(banned);
    }
    expect(result.structuredResponse).toEqual(response);
  });

  test("close is safe to call when setup started nothing", async () => {
    const { engine } = engineWith([]);
    await engine.close();
    expect(engine.id).toBe("deepagents");
    expect(engine.modelSpec).toBe("anthropic:claude-sonnet-5");
  });
});
