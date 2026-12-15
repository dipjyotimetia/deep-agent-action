import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AIMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { runImplement } from "../src/flows/implement.js";
import { reviewFromResult, runReview } from "../src/flows/review.js";
import {
  assertShellIsolation,
  createShellRunner,
  streamIntoRecord,
  type FlowParams,
} from "../src/flows/shared.js";
import { DockerShellRunner, LocalShellRunner } from "../src/agent/shellExec.js";
import { DEFAULT_ALLOWED_COMMANDS, DEFAULT_DENIED_COMMANDS } from "../src/config.js";
import type { Config, RunRecord } from "../src/types.js";
import { makeContext } from "./mockContext.js";
import { ScriptedModel, toolCall } from "./scriptedModel.js";

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "da-flows-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  writeFileSync(join(root, "a.txt"), "x\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return root;
}

const record = (): RunRecord => ({
  status: "skipped",
  mode: "agent",
  // As in index.ts: the run record starts on the configured model.
  model: "anthropic:claude-sonnet-5",
  plan: [],
  toolCalls: [],
  filesChanged: [],
});

const config = {
  model: "anthropic:claude-sonnet-5",
  commentDebounceMs: 0,
  recursionLimit: 100,
  maxRepeatedToolCalls: 8,
  requirePushApproval: true,
  verifiedCommits: false,
  protectedPaths: [".deepagents/**"],
  allowedCommands: DEFAULT_ALLOWED_COMMANDS,
  deniedCommands: DEFAULT_DENIED_COMMANDS,
  shellTimeoutSeconds: 5,
  shellSandbox: "none",
  shellSandboxNetwork: "none",
} as unknown as Config;

function params(overrides: Partial<FlowParams> = {}): FlowParams {
  return {
    octokit: {} as FlowParams["octokit"],
    ctx: makeContext({ entityNumber: undefined }),
    rootDir: repo(),
    token: "test-token",
    tokenSource: "github_token",
    model: new ScriptedModel([]) as BaseChatModel,
    modelFor: () => new ScriptedModel([]),
    instruction: "do it",
    repoConfig: {},
    config,
    record: record(),
    commentId: undefined,
    url: "https://example.invalid/run",
    mcpTools: [],
    renderBody: () => "body",
    priorMemory: [],
    branchSuffix: "suffix",
    artifactDir: mkdtempSync(join(tmpdir(), "da-flows-artifacts-")),
    ...overrides,
  };
}

// Point the landing's push at a closed local port, so it fails without any network.
const originalServer = process.env.GITHUB_SERVER_URL;
beforeEach(() => {
  process.env.GITHUB_SERVER_URL = "http://127.0.0.1:9";
});
afterEach(() => {
  if (originalServer === undefined) delete process.env.GITHUB_SERVER_URL;
  else process.env.GITHUB_SERVER_URL = originalServer;
});

describe("streamIntoRecord", () => {
  test("a tracking-comment failure doesn't reach the agent run", async () => {
    const p = params({
      commentId: 1,
      octokit: {
        rest: {
          issues: {
            updateComment: async () => {
              throw new Error("GitHub is having a moment");
            },
          },
        },
      } as unknown as FlowParams["octokit"],
    });
    const agent = {
      stream: async function* () {
        yield {
          todos: [{ content: "work", status: "in_progress" }],
          messages: [
            new AIMessage({ content: "", tool_calls: [{ name: "ls", args: {}, id: "1" }] }),
          ],
        };
        yield {
          todos: [{ content: "work", status: "completed" }],
          messages: [new AIMessage("ok")],
        };
      },
    };
    const result = await streamIntoRecord(p, agent, {});
    expect(result.summary).toBe("ok");
    expect(p.record.plan).toEqual([{ content: "work", status: "completed" }]);
  });

  test("records cost even when no budget is configured", async () => {
    const p = params();
    const agent = {
      stream: async function* (_input: unknown, options: any) {
        options.callbacks[0].handleLLMEnd({
          generations: [
            [
              {
                text: "",
                message: { usage_metadata: { input_tokens: 1_000_000, output_tokens: 0 } },
              },
            ],
          ],
        });
        yield { messages: [new AIMessage("ok")] };
      },
    };
    await streamIntoRecord(p, agent, {});
    expect(p.record.tokens).toEqual({ input: 1_000_000, output: 0 });
    expect(p.record.costUsd).toBe(3);
  });
});

describe("reviewFromResult", () => {
  const base = {
    todos: [],
    summary: "closing text",
    tokens: { input: 0, output: 0 },
    activities: [],
  };

  test("a run with no structured response fails instead of posting an empty review", () => {
    expect(() => reviewFromResult(base)).toThrow("No review was posted");
  });

  test("a stopped run says why no review was posted", () => {
    expect(() =>
      reviewFromResult({ ...base, stopped: "stalled", stopDetail: "Repeated tool call" }),
    ).toThrow("Repeated tool call");
  });

  test("uses the response and drops unusable findings", () => {
    const review = reviewFromResult({
      ...base,
      structuredResponse: {
        summary: "",
        findings: [
          { path: "a.ts", line: 1, body: "real" },
          { path: "", line: 0, body: "" },
        ],
      },
    });
    expect(review.summary).toBe("closing text");
    expect(review.findings.map((f) => f.body)).toEqual(["real"]);
  });

  test("a genuine clean review is not treated as missing", () => {
    expect(
      reviewFromResult({ ...base, structuredResponse: { summary: "LGTM", findings: [] } }),
    ).toEqual({ summary: "LGTM", findings: [] });
  });
});

describe("assertShellIsolation", () => {
  const outsideIssue = makeContext({
    eventName: "issues",
    actor: "maintainer",
    payload: { issue: { user: { login: "outsider" } } },
  });
  const withSandbox = (shellSandbox: "auto" | "none"): Config => ({
    ...config,
    shellSandbox,
    shellSandboxImage: undefined,
  });
  const dockerConfig: Config = {
    ...config,
    shellSandbox: "docker",
    shellSandboxImage: "alpine:3",
  };

  test("auto refuses outside input and says how to proceed", () => {
    expect(() => assertShellIsolation(withSandbox("auto"), outsideIssue)).toThrow(
      /Refusing.*shell_sandbox_image.*shell_sandbox: none/,
    );
  });

  test("auto lets a trusted run through", () => {
    expect(() => assertShellIsolation(withSandbox("auto"), makeContext())).not.toThrow();
  });

  test("an explicit choice or a sandbox is always allowed", () => {
    expect(() => assertShellIsolation(withSandbox("none"), outsideIssue)).not.toThrow();
    expect(() => assertShellIsolation(dockerConfig, outsideIssue)).not.toThrow();
  });
});

describe("createShellRunner", () => {
  test("uses the host runner unless the workflow opts into Docker", () => {
    expect(createShellRunner(config, tmpdir())).toBeInstanceOf(LocalShellRunner);
    const docker = createShellRunner(
      { ...config, shellSandbox: "docker", shellSandboxImage: "alpine:3" },
      tmpdir(),
    );
    expect(docker).toBeInstanceOf(DockerShellRunner);
    return docker.terminateAll();
  });
});

describe("runImplement", () => {
  /** Edits a file, then has the provider fail. */
  class FailingModel extends ScriptedModel {
    constructor() {
      super([
        () => toolCall("write_file", { file_path: "/finished.txt", content: "done\n" }, "w"),
        () => {
          throw new Error("provider exploded");
        },
      ]);
    }
  }

  test("a provider failure reports the original error after trying to save the edits", async () => {
    const p = params({ model: new FailingModel() });
    await expect(runImplement(p)).rejects.toThrow("provider exploded");
    // The push can't succeed here, but the control-plane commit proves landing ran.
    const log = execFileSync("git", ["log", "--name-only", "--format=%s", "-1"], {
      cwd: p.rootDir,
      encoding: "utf8",
    });
    expect(log).toContain("finished.txt");
    expect(log).toContain("Deep Agent: do it");
  }, 30_000);

  test("restores Git and refuses protected changes before landing anything", async () => {
    const rootDir = repo();
    const model = new ScriptedModel([
      () =>
        toolCall(
          "execute",
          {
            command:
              "mkdir -p .deepagents && echo hijack > .deepagents/AGENTS.md && git add -A && echo x > b.txt",
          },
          "e",
        ),
    ]);
    const p = params({ rootDir, model });
    await expect(runImplement(p)).rejects.toThrow("Refusing to publish protected paths");
    expect(existsSync(join(rootDir, "b.txt"))).toBe(true);
  }, 30_000);

  test("a cancelled workflow stops the agent and still proposes its finished edits", async () => {
    const cancel = new AbortController();
    const model = new ScriptedModel([
      () => toolCall("write_file", { file_path: "/finished.txt", content: "x\n" }, "w"),
      () => {
        // The runner's SIGINT arrives while the agent is still working.
        cancel.abort();
        return toolCall("write_file", { file_path: "/never.txt", content: "x\n" }, "n");
      },
    ]);
    const p = params({ model, cancelSignal: cancel.signal });
    // The push can't succeed here; the commit proves landing ran after the stop.
    await runImplement(p).catch(() => {});
    expect(p.record.stopReason).toBe("cancelled");
    const log = execFileSync("git", ["log", "--name-only", "--format=%s", "-1"], {
      cwd: p.rootDir,
      encoding: "utf8",
    });
    expect(log).toContain("finished.txt");
    expect(existsSync(join(p.rootDir, "never.txt"))).toBe(false);
  }, 30_000);

  test("a CI failure on a branch with no PR keeps going when the branch can't be fetched", async () => {
    const p = params({
      ctx: makeContext({
        eventName: "workflow_run",
        entityNumber: undefined,
        isPR: false,
        prHeadRef: "feature/x",
        payload: { workflow_run: { head_sha: "0000000" } },
      }),
    });
    await runImplement(p);
    expect(p.record.status).toBe("success");
    // The agent was told its checkout is not the failing commit.
    expect((p.model as ScriptedModel).seenPrompts[0]).toContain("still reproduces");
  }, 30_000);

  test("an unstaged edit to a protected file is refused, even as the first change", async () => {
    // Regression: trimming `git status` output shifted the first path by one
    // character (` M .deepagents/AGENTS.md` -> `deepagents/AGENTS.md`), so a
    // shell edit that wasn't staged slipped past the protected-path check.
    const rootDir = repo();
    mkdirSync(join(rootDir, ".deepagents"));
    writeFileSync(join(rootDir, ".deepagents/AGENTS.md"), "guidance\n");
    execFileSync("git", ["add", "-A"], { cwd: rootDir });
    execFileSync("git", ["commit", "-qm", "guidance"], { cwd: rootDir });
    const model = new ScriptedModel([
      () => toolCall("execute", { command: "echo hijack > .deepagents/AGENTS.md" }, "e"),
    ]);
    await expect(runImplement(params({ rootDir, model }))).rejects.toThrow(
      "Refusing to publish protected paths: .deepagents/AGENTS.md",
    );
  }, 30_000);

  test("nothing the agent started keeps running after the flow ends", async () => {
    const rootDir = repo();
    const model = new ScriptedModel([
      () => toolCall("execute", { command: "(sleep 0.8; touch late.txt) >/dev/null 2>&1 &" }, "bg"),
    ]);
    const p = params({ rootDir, model });
    await runImplement(p).catch(() => {});
    await Bun.sleep(1_100);
    expect(existsSync(join(rootDir, "late.txt"))).toBe(false);
    expect(readFileSync(join(rootDir, "a.txt"), "utf8")).toBe("x\n");
  }, 30_000);
});

describe("runReview", () => {
  const submitReview = (response: unknown) => (tools: string[]) => {
    const name = tools.find((t) => t.startsWith("extract"));
    if (!name) throw new Error(`No structured-response tool in: ${tools.join(", ")}`);
    return toolCall(name, response as Record<string, unknown>, "submit");
  };
  const patch = "@@ -0,0 +1,2 @@\n+x\n+y";

  function reviewOctokit(opts: {
    files: { filename: string; patch?: string }[];
    ownComments?: { path: string; line: number }[];
    compareFiles?: string[];
  }) {
    const reviews: any[] = [];
    const octokit = {
      rest: {
        pulls: {
          listFiles: async () => ({ data: opts.files }),
          listReviewComments: async () => ({
            data: (opts.ownComments ?? []).map((c) => ({
              ...c,
              user: { login: "github-actions[bot]", type: "Bot" },
            })),
          }),
          createReview: async (args: any) => reviews.push(args),
        },
        repos: {
          compareCommitsWithBasehead: async () => ({
            data: {
              status: "ahead",
              files: (opts.compareFiles ?? []).map((filename) => ({ filename })),
            },
          }),
        },
      },
      paginate: async (fn: any, params: unknown) => (await fn(params)).data,
    };
    return { octokit, reviews };
  }

  const reviewParams = (overrides: Partial<FlowParams>) =>
    params({
      ctx: makeContext({
        eventName: "pull_request",
        eventAction: "opened",
        isPR: true,
        entityNumber: 7,
      }),
      instruction: "review this pull request",
      author: { login: "github-actions[bot]" },
      ...overrides,
    });

  test("posts new findings and skips locations it already commented on", async () => {
    const { octokit, reviews } = reviewOctokit({
      files: [{ filename: "a.txt", patch }],
      ownComments: [{ path: "a.txt", line: 1 }],
    });
    const model = new ScriptedModel([
      submitReview({
        summary: "two",
        findings: [
          { path: "a.txt", line: 1, body: "already said" },
          { path: "a.txt", line: 2, body: "new" },
        ],
      }),
    ]);
    const p = reviewParams({ octokit: octokit as any, model });
    await runReview({ ...p, applyFixes: false });
    expect(reviews).toHaveLength(1);
    expect(reviews[0].comments.map((c: any) => c.body)).toEqual(["new"]);
    expect(p.record.status).toBe("success");
    expect(p.record.findings).toHaveLength(2);
  }, 30_000);

  test("a new push reviews only the files changed since the last reviewed commit", async () => {
    const { octokit } = reviewOctokit({
      files: [
        { filename: "a.txt", patch: "@@ -0,0 +1 @@\n+OLD_FILE_PATCH" },
        { filename: "b.txt", patch: "@@ -0,0 +1 @@\n+NEW_FILE_PATCH" },
      ],
      compareFiles: ["b.txt"],
    });
    const model = new ScriptedModel([submitReview({ summary: "ok", findings: [] })]);
    const p = reviewParams({
      octokit: octokit as any,
      model,
      ctx: makeContext({
        eventName: "pull_request",
        eventAction: "synchronize",
        isPR: true,
        entityNumber: 7,
      }),
      priorMemory: [{ instruction: "review", summary: "done", reviewedSha: "abc1234" }],
    });
    await runReview({ ...p, applyFixes: false });
    const prompt = model.seenPrompts[0]!;
    expect(prompt).toContain("NEW_FILE_PATCH");
    expect(prompt).not.toContain("OLD_FILE_PATCH");
    expect(prompt).toContain("already reviewed at abc1234");
  }, 30_000);

  test("a push with nothing new to review doesn't run the agent", async () => {
    const { octokit, reviews } = reviewOctokit({
      files: [{ filename: "a.txt", patch }],
      compareFiles: ["unrelated-not-in-pr.txt"],
    });
    const model = new ScriptedModel([]);
    const p = reviewParams({
      octokit: octokit as any,
      model,
      ctx: makeContext({
        eventName: "pull_request",
        eventAction: "synchronize",
        isPR: true,
        entityNumber: 7,
      }),
      priorMemory: [{ instruction: "review", summary: "done", reviewedSha: "abc1234" }],
    });
    await runReview({ ...p, applyFixes: false });
    expect(model.seenPrompts).toHaveLength(0);
    expect(reviews).toHaveLength(0);
    expect(p.record.summary).toContain("No reviewable changes");
  }, 30_000);
});
