import { describe, expect, test } from "bun:test";
import {
  sanitizeBranchName,
  generateBranchName,
  buildRunBranchSuffix,
  explainGitHubError,
  isMissingRemoteBranchStatus,
  buildPrBody,
  baseTrackingRef,
  closesIssue,
  deleteProposedBranches,
  commitBody,
  resolveCoAuthor,
  reuseExistingPr,
  stripCheckoutCredentials,
} from "../src/github/ops.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeContext } from "./mockContext.js";

describe("sanitizeBranchName", () => {
  test("replaces unsafe characters", () => {
    expect(sanitizeBranchName("feat/Fix Bug! (#12)")).toBe("feat/Fix-Bug-12");
  });
  test("strips leading/trailing separators", () => {
    expect(sanitizeBranchName("--/foo/--")).toBe("foo");
  });
  test("caps length", () => {
    expect(sanitizeBranchName("a".repeat(300)).length).toBe(240);
  });
});

describe("generateBranchName", () => {
  test("issue branch is stable per issue (no run-suffix)", () => {
    const ctx = makeContext({ isPR: false, entityNumber: 12 });
    expect(generateBranchName(ctx, "987")).toBe("deep-agent/issue-12");
  });
  test("issue branch name doesn't change across separate runs (continuity)", () => {
    const ctx = makeContext({ isPR: false, entityNumber: 12 });
    expect(generateBranchName(ctx, "111")).toBe(generateBranchName(ctx, "222"));
  });
  test("dispatch branch when no entity falls back to the run-scoped suffix", () => {
    const ctx = makeContext({ isPR: false, entityNumber: undefined });
    expect(generateBranchName(ctx, "5")).toBe("deep-agent/dispatch-5");
  });
});

describe("buildRunBranchSuffix", () => {
  test("uses the composite action invocation id to isolate matrix copies", () => {
    expect(
      buildRunBranchSuffix({
        DEEP_AGENT_INVOCATION_ID: "6b354af1-9d47-4aa1-b2d0-b60f6bc242f4",
        GITHUB_RUN_ID: "30462463978",
        GITHUB_JOB: "matrix-job",
        GITHUB_ACTION: "agent",
      }),
    ).toBe("6b354af1-9d47-4aa1-b2d0-b60f6bc242f4");
  });

  test("separates action invocations within the same workflow run", () => {
    expect(
      buildRunBranchSuffix({
        GITHUB_RUN_ID: "30462463978",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_JOB: "implement",
        GITHUB_ACTION: "agent",
      }),
    ).toBe("30462463978-1-implement-agent");
    expect(
      buildRunBranchSuffix({
        GITHUB_RUN_ID: "30462463978",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_JOB: "approval-gate",
        GITHUB_ACTION: "agent",
      }),
    ).toBe("30462463978-1-approval-gate-agent");
  });
});

describe("isMissingRemoteBranchStatus", () => {
  test("recognizes only git ls-remote's missing-ref exit status", () => {
    expect(isMissingRemoteBranchStatus(2)).toBe(true);
    expect(isMissingRemoteBranchStatus(1)).toBe(false);
    expect(isMissingRemoteBranchStatus(128)).toBe(false);
    expect(isMissingRemoteBranchStatus(undefined)).toBe(false);
  });
});

describe("buildPrBody", () => {
  test("references the issue number when present", () => {
    const ctx = makeContext({ entityNumber: 12 });
    expect(buildPrBody(ctx, "fix the typo")).toContain("#12");
    expect(buildPrBody(ctx, "fix the typo")).toContain("fix the typo");
  });

  test("omits the issue reference for a bare dispatch", () => {
    const ctx = makeContext({ entityNumber: undefined });
    expect(buildPrBody(ctx, "do the thing")).not.toContain("#undefined");
  });
});

describe("reuseExistingPr", () => {
  const ctx = makeContext({ owner: "acme", repo: "widgets", entityNumber: 12 });

  test("returns undefined when no PR exists for the branch", async () => {
    const octokit = { rest: { pulls: { list: async () => ({ data: [] }) } } } as any;
    expect(await reuseExistingPr(octokit, ctx, "deep-agent/issue-12")).toBeUndefined();
  });

  test("does not hide a PR lookup failure during landing", async () => {
    const octokit = {
      rest: {
        pulls: {
          list: async () => {
            throw new Error("GitHub API unavailable");
          },
        },
      },
    } as any;

    await expect(reuseExistingPr(octokit, ctx, "deep-agent/issue-12")).rejects.toThrow(
      "GitHub API unavailable",
    );
  });

  test("reuses an open PR without reopening it", async () => {
    let updated = false;
    const octokit = {
      rest: {
        pulls: {
          list: async () => ({
            data: [{ state: "open", merged_at: null, html_url: "https://github.com/x/1" }],
          }),
          update: async () => {
            updated = true;
          },
        },
      },
    } as any;
    expect(await reuseExistingPr(octokit, ctx, "deep-agent/issue-12")).toEqual({
      url: "https://github.com/x/1",
      isDraft: false,
    });
    expect(updated).toBe(false);
  });

  test("converts a reused ready PR to draft when approval is required", async () => {
    let convertedWith: unknown;
    const octokit = {
      rest: {
        pulls: {
          list: async () => ({
            data: [
              {
                number: 7,
                node_id: "PR_kwDOExample",
                state: "open",
                draft: false,
                merged_at: null,
                html_url: "https://github.com/x/7",
              },
            ],
          }),
        },
      },
      graphql: async (_query: string, variables: unknown) => {
        convertedWith = variables;
        return { convertPullRequestToDraft: { pullRequest: { isDraft: true } } };
      },
    } as any;

    expect(
      await reuseExistingPr(octokit, ctx, "deep-agent/issue-12", { requireDraft: true }),
    ).toEqual({
      url: "https://github.com/x/7",
      isDraft: true,
    });
    expect(convertedWith).toEqual({ pullRequestId: "PR_kwDOExample" });
  });

  test("reports an existing draft PR as still approval-pending", async () => {
    const octokit = {
      rest: {
        pulls: {
          list: async () => ({
            data: [
              {
                number: 7,
                state: "open",
                draft: true,
                merged_at: null,
                html_url: "https://github.com/x/7",
              },
            ],
          }),
        },
      },
      graphql: async () => {
        throw new Error("draft PR must not be converted again");
      },
    } as any;

    expect(await reuseExistingPr(octokit, ctx, "deep-agent/issue-12")).toEqual({
      url: "https://github.com/x/7",
      isDraft: true,
    });
  });

  test("never reopens a PR someone closed: only open PRs are looked up", async () => {
    let listedWith: any;
    let updated = false;
    const octokit = {
      rest: {
        pulls: {
          list: async (args: any) => {
            listedWith = args;
            // GitHub filters by state; a closed PR is not returned for state "open".
            return { data: [] };
          },
          update: async () => {
            updated = true;
          },
        },
      },
    } as any;
    expect(await reuseExistingPr(octokit, ctx, "deep-agent/issue-12")).toBeUndefined();
    expect(listedWith.state).toBe("open");
    expect(updated).toBe(false);
  });

  test("ignores a merged PR (lets the caller open a new one)", async () => {
    const octokit = {
      rest: {
        pulls: {
          list: async () => ({
            data: [
              { state: "closed", merged_at: "2024-01-01", html_url: "https://github.com/x/3" },
            ],
          }),
        },
      },
    } as any;
    expect(await reuseExistingPr(octokit, ctx, "deep-agent/issue-12")).toBeUndefined();
  });
});

describe("explainGitHubError", () => {
  test("adds an actionable hint for the create-PR permission error", () => {
    const out = explainGitHubError(
      "GitHub Actions is not permitted to create or approve pull requests.",
    );
    expect(out).toContain("Allow GitHub Actions to create and approve pull requests");
    expect(out).toContain("app_id");
  });

  test("passes unrelated messages through unchanged", () => {
    expect(explainGitHubError("Validation failed: head sha can't be blank")).toBe(
      "Validation failed: head sha can't be blank",
    );
  });

  test("adds a hint for protected-branch rejections", () => {
    const out = explainGitHubError(
      "git push failed: remote: error: GH006: Protected branch update failed for refs/heads/main.",
    );
    expect(out).toContain("protection rules");
    expect(out).toContain("require_push_approval");
  });

  test("adds a hint for non-fast-forward pushes", () => {
    const out = explainGitHubError("git push failed: ! [rejected] main -> main (non-fast-forward)");
    expect(out).toContain("branch moved");
    expect(out).toContain("concurrency");
  });
});

describe("stripCheckoutCredentials", () => {
  test("removes persisted checkout credentials before the agent can run git", () => {
    const root = mkdtempSync(join(tmpdir(), "deep-agent-git-credentials-"));
    const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    git(["init"]);
    git(["remote", "add", "origin", "https://x-access-token:secret@github.com/acme/widgets.git"]);
    git(["config", "http.https://github.com/.extraheader", "AUTHORIZATION: basic secret"]);
    git(["config", "credential.helper", "store"]);

    stripCheckoutCredentials(root, "https://github.com/acme/widgets.git");

    expect(() =>
      git(["config", "--local", "--get-all", "http.https://github.com/.extraheader"]),
    ).toThrow();
    expect(() => git(["config", "--local", "--get-all", "credential.helper"])).toThrow();
    expect(git(["remote", "get-url", "origin"]).trim()).toBe("https://github.com/acme/widgets.git");
  });
});

describe("PR body and commit details", () => {
  test("includes the agent's summary, closes the issue, and links the run", () => {
    const ctx = makeContext({ eventName: "issue_comment", entityNumber: 12, isPR: false });
    const body = buildPrBody(ctx, "fix it", {
      summary: "Fixed the parser.",
      runUrl: "https://github.com/acme/widgets/actions/runs/1",
    });
    expect(body).toContain("**What the agent did:**\n\nFixed the parser.");
    expect(body).toContain("Closes #12");
    expect(body).toContain("[Workflow run](https://github.com/acme/widgets/actions/runs/1)");
  });

  test("only issue-driven runs close something", () => {
    expect(closesIssue(makeContext({ eventName: "issues", entityNumber: 3, isPR: false }))).toBe(
      true,
    );
    expect(
      closesIssue(makeContext({ eventName: "issue_comment", entityNumber: 3, isPR: true })),
    ).toBe(false);
    expect(
      closesIssue(makeContext({ eventName: "workflow_dispatch", entityNumber: undefined })),
    ).toBe(false);
  });

  test("credits the requester with their noreply address, never a bot", async () => {
    const octokit = (data: any) =>
      ({ rest: { users: { getByUsername: async () => ({ data }) } } }) as any;
    const alice = await resolveCoAuthor(octokit({ login: "alice", id: 9, type: "User" }), "alice");
    expect(alice).toEqual({ name: "alice", email: "9+alice@users.noreply.github.com" });
    expect(commitBody({ coAuthor: alice })).toBe(
      "Co-authored-by: alice <9+alice@users.noreply.github.com>",
    );
    expect(await resolveCoAuthor(octokit({ login: "x", id: 1, type: "Bot" }), "x")).toBeUndefined();
    expect(await resolveCoAuthor(octokit({}), "dependabot[bot]")).toBeUndefined();
    expect(commitBody({})).toBeUndefined();
  });
});

describe("baseTrackingRef", () => {
  test("maps a safe base branch to origin/<base> and refuses odd names", () => {
    expect(baseTrackingRef("main")).toBe("refs/remotes/origin/main");
    expect(baseTrackingRef("release/1.x")).toBe("refs/remotes/origin/release/1.x");
    expect(baseTrackingRef("bad name")).toBeUndefined();
    expect(baseTrackingRef(undefined)).toBeUndefined();
  });
});

describe("deleteProposedBranches", () => {
  test("deletes only this PR's proposed branches", async () => {
    const deleted: string[] = [];
    const octokit = {
      rest: {
        git: {
          listMatchingRefs: async ({ ref }: any) => {
            expect(ref).toBe("heads/deep-agent/proposed/12-");
            return {
              data: [
                { ref: "refs/heads/deep-agent/proposed/12-100-1" },
                { ref: "refs/heads/deep-agent/proposed/12-101-1" },
              ],
            };
          },
          deleteRef: async ({ ref }: any) => deleted.push(ref),
        },
      },
    } as any;
    const out = await deleteProposedBranches(
      octokit,
      makeContext({ entityNumber: 12, isPR: true }),
    );
    expect(deleted).toEqual([
      "heads/deep-agent/proposed/12-100-1",
      "heads/deep-agent/proposed/12-101-1",
    ]);
    expect(out).toEqual(["deep-agent/proposed/12-100-1", "deep-agent/proposed/12-101-1"]);
    expect(await deleteProposedBranches(octokit, makeContext({ entityNumber: undefined }))).toEqual(
      [],
    );
  });
});
