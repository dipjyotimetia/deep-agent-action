import { describe, expect, test } from "bun:test";
import {
  parsePorcelainStatus,
  ensureRefExists,
  createCommitOnBranchMutation,
  landChangesVerified,
} from "../src/github/graphqlCommit.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeContext } from "./mockContext.js";

describe("parsePorcelainStatus", () => {
  test("empty output yields no changes", () => {
    expect(parsePorcelainStatus("")).toEqual({ additionPaths: [], deletionPaths: [] });
  });

  test("classifies modified, added, and untracked files as additions", () => {
    const out = [" M src/foo.ts", "A  src/bar.ts", "?? src/baz.ts"].join("\n");
    expect(parsePorcelainStatus(out)).toEqual({
      additionPaths: ["src/foo.ts", "src/bar.ts", "src/baz.ts"],
      deletionPaths: [],
    });
  });

  test("classifies deleted files as deletions", () => {
    const out = " D src/old.ts";
    expect(parsePorcelainStatus(out)).toEqual({
      additionPaths: [],
      deletionPaths: ["src/old.ts"],
    });
  });

  test("classifies a rename as a deletion of the old path plus an addition of the new path", () => {
    const out = "R  src/old.ts -> src/new.ts";
    expect(parsePorcelainStatus(out)).toEqual({
      additionPaths: ["src/new.ts"],
      deletionPaths: ["src/old.ts"],
    });
  });

  test("ignores blank lines", () => {
    const out = " M src/foo.ts\n\n";
    expect(parsePorcelainStatus(out)).toEqual({
      additionPaths: ["src/foo.ts"],
      deletionPaths: [],
    });
  });
});

describe("ensureRefExists", () => {
  const params = {
    owner: "acme",
    repo: "widgets",
    branch: "deep-agent/issue-12",
    fromSha: "abc123",
  };

  test("no-ops when the ref already exists", async () => {
    let created = false;
    const octokit = {
      rest: {
        git: {
          getRef: async () => ({ data: {} }),
          createRef: async () => {
            created = true;
          },
        },
      },
    } as any;
    await ensureRefExists(octokit, params);
    expect(created).toBe(false);
  });

  test("creates the ref when it's missing (404)", async () => {
    let createdWith: unknown;
    const octokit = {
      rest: {
        git: {
          getRef: async () => {
            throw Object.assign(new Error("Not Found"), { status: 404 });
          },
          createRef: async (args: unknown) => {
            createdWith = args;
          },
        },
      },
    } as any;
    await ensureRefExists(octokit, params);
    expect(createdWith).toEqual({
      owner: "acme",
      repo: "widgets",
      ref: "refs/heads/deep-agent/issue-12",
      sha: "abc123",
    });
  });

  test("rethrows non-404 errors from the existence check", async () => {
    const octokit = {
      rest: {
        git: {
          getRef: async () =>
            Promise.reject(Object.assign(new Error("Server Error"), { status: 500 })),
        },
      },
    } as any;
    await expect(ensureRefExists(octokit, params)).rejects.toBeDefined();
  });
});

describe("createCommitOnBranchMutation", () => {
  test("returns the commit from a successful mutation", async () => {
    const octokit = {
      graphql: async () => ({
        createCommitOnBranch: { commit: { oid: "deadbeef", url: "https://github.com/x" } },
      }),
    } as any;
    const result = await createCommitOnBranchMutation(octokit, {
      owner: "acme",
      repo: "widgets",
      branch: "deep-agent/issue-12",
      expectedHeadOid: "abc123",
      message: "Deep Agent: fix the bug",
      additions: [],
      deletions: [],
    });
    expect(result).toEqual({ oid: "deadbeef", url: "https://github.com/x" });
  });

  test("wraps a stale expectedHeadOid failure with an actionable hint", async () => {
    const octokit = {
      graphql: async () => {
        throw new Error("failed to push some refs: expected head oid mismatch");
      },
    } as any;
    await expect(
      createCommitOnBranchMutation(octokit, {
        owner: "acme",
        repo: "widgets",
        branch: "deep-agent/issue-12",
        expectedHeadOid: "abc123",
        message: "Deep Agent: fix the bug",
        additions: [],
        deletions: [],
      }),
    ).rejects.toThrow(/branch moved/);
  });
});

describe("landChangesVerified", () => {
  function repoWithChange(): string {
    const root = mkdtempSync(join(tmpdir(), "da-verified-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.name", "t");
    git("config", "user.email", "t@t");
    writeFileSync(join(root, "a.txt"), "x\n");
    writeFileSync(join(root, "gone.txt"), "y\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    writeFileSync(join(root, "a.txt"), "changed\n");
    rmSync(join(root, "gone.txt"));
    return root;
  }

  /** Fake GitHub: records refs created, mutations and PRs opened. */
  function fakeGitHub(
    opts: { refExists?: boolean; openPr?: { html_url: string; draft: boolean } } = {},
  ) {
    const log: { refs: string[]; mutations: any[]; prs: any[] } = {
      refs: [],
      mutations: [],
      prs: [],
    };
    const octokit = {
      rest: {
        repos: {
          getBranch: async ({ branch }: any) => ({ data: { commit: { sha: `sha-of-${branch}` } } }),
        },
        git: {
          getRef: async () => {
            if (opts.refExists) return { data: {} };
            throw Object.assign(new Error("Not Found"), { status: 404 });
          },
          createRef: async ({ ref, sha }: any) => log.refs.push(`${ref}@${sha}`),
        },
        pulls: {
          list: async () => ({
            data: opts.openPr ? [{ ...opts.openPr, merged_at: null, state: "open" }] : [],
          }),
          create: async (args: any) => {
            log.prs.push(args);
            return { data: { html_url: "https://github.com/acme/widgets/pull/9" } };
          },
        },
      },
      graphql: async (_query: string, vars: any) => {
        log.mutations.push(vars.input);
        return { createCommitOnBranch: { commit: { oid: "new-oid", url: "u" } } };
      },
    };
    return { octokit: octokit as any, log };
  }

  const details = {
    summary: "Changed a.txt.",
    coAuthor: { name: "alice", email: "9+alice@users.noreply.github.com" },
  };

  test("issue mode branches off the base, commits verified, and opens a draft PR", async () => {
    const { octokit, log } = fakeGitHub();
    const result = await landChangesVerified({
      octokit,
      ctx: makeContext({ eventName: "issues", entityNumber: 12, isPR: false }),
      rootDir: repoWithChange(),
      isPRMode: false,
      instruction: "fix it",
      branchSuffix: "s",
      requireApproval: true,
      baseBranch: "main",
      details,
    });
    expect(log.refs).toEqual(["refs/heads/deep-agent/issue-12@sha-of-main"]);
    const input = log.mutations[0];
    expect(input.expectedHeadOid).toBe("sha-of-main");
    expect(input.message.body).toContain("Co-authored-by: alice");
    expect(input.fileChanges.additions.map((a: any) => a.path)).toEqual(["a.txt"]);
    expect(input.fileChanges.deletions).toEqual([{ path: "gone.txt" }]);
    expect(log.prs[0]).toMatchObject({ draft: true, base: "main", head: "deep-agent/issue-12" });
    expect(log.prs[0].body).toContain("Closes #12");
    expect(result).toMatchObject({ approvalPending: true, commitSha: "new-oid" });
  });

  test("PR mode with approval commits to a proposed branch and returns a compare link", async () => {
    const { octokit, log } = fakeGitHub();
    const result = await landChangesVerified({
      octokit,
      ctx: makeContext({
        eventName: "issue_comment",
        isPR: true,
        entityNumber: 7,
        prHeadRef: "feature",
        prHeadRepoFullName: "acme/widgets",
        prBaseRepoFullName: "acme/widgets",
      }),
      rootDir: repoWithChange(),
      isPRMode: true,
      instruction: "fix it",
      branchSuffix: "s",
      requireApproval: true,
    });
    expect(log.refs).toEqual(["refs/heads/deep-agent/proposed/7-s@sha-of-feature"]);
    expect(log.mutations[0].branch.branchName).toBe("deep-agent/proposed/7-s");
    expect(result.prUrl).toContain("/compare/feature...deep-agent/proposed/7-s");
    expect(log.prs).toHaveLength(0);
  });

  test("continuing an issue branch reuses its open PR instead of opening another", async () => {
    const { octokit, log } = fakeGitHub({
      openPr: { html_url: "https://github.com/acme/widgets/pull/3", draft: true },
    });
    const result = await landChangesVerified({
      octokit,
      ctx: makeContext({ eventName: "issue_comment", entityNumber: 12, isPR: false }),
      rootDir: repoWithChange(),
      isPRMode: false,
      instruction: "more",
      branchSuffix: "s",
      requireApproval: true,
      continuingBranch: true,
    });
    expect(log.refs).toEqual([]);
    expect(log.mutations[0].expectedHeadOid).toBe("sha-of-deep-agent/issue-12");
    expect(log.prs).toHaveLength(0);
    expect(result.prUrl).toBe("https://github.com/acme/widgets/pull/3");
  });
});
