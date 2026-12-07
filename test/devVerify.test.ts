import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findProtectedPaths } from "../src/github/protectedPaths.js";
import {
  declaresUnverified,
  decideCommit,
  decideStop,
  fingerprint,
  isFresh,
  isGitCommit,
  matchChecklist,
  parseChecklist,
  parseGateMode,
  planChecks,
  REPO_ROOT,
  relatedTests,
  type Stamp,
  touchesCode,
} from "../scripts/dev/lib.js";

const exists = (p: string) => existsSync(join(REPO_ROOT, p));

describe("isGitCommit", () => {
  test.each([
    "git commit -m x",
    "git add -A && git commit -m 'msg'",
    "git -C /repo commit --amend",
    "git -c user.name=x commit -m y",
    "GIT_AUTHOR_NAME=x git commit -m y",
    "bun run verify; git commit -am done",
    "git --no-pager commit",
  ])("detects %p", (cmd) => expect(isGitCommit(cmd)).toBe(true));

  test.each([
    "git log --grep commit",
    "echo git commit",
    "git status",
    "git commit-tree abc",
    "gh api repos/x/y/commits",
    "",
  ])("ignores %p", (cmd) => expect(isGitCommit(cmd)).toBe(false));
});

describe("commit gate", () => {
  const base = { verified: false, declaredUnverified: false, priorBlocks: 0 };

  test("off and verified commits pass", () => {
    expect(decideCommit({ ...base, mode: "off" }).action).toBe("allow");
    expect(decideCommit({ ...base, mode: "enforce", verified: true }).action).toBe("allow");
  });

  test("an explained Verified-By: none trailer passes", () => {
    const cmd = `git commit -m "docs" -m "Verified-By: none (docs only)"`;
    expect(declaresUnverified(cmd)).toBe(true);
    expect(decideCommit({ ...base, mode: "enforce", declaredUnverified: true }).action).toBe(
      "allow",
    );
  });

  test("observe logs instead of blocking", () => {
    expect(decideCommit({ ...base, mode: "observe" }).action).toBe("log");
  });

  test("enforce blocks twice, then lets the next commit through", () => {
    expect(decideCommit({ ...base, mode: "enforce", priorBlocks: 0 }).action).toBe("block");
    expect(decideCommit({ ...base, mode: "enforce", priorBlocks: 1 }).action).toBe("block");
    expect(decideCommit({ ...base, mode: "enforce", priorBlocks: 2 }).action).toBe("log");
  });

  test("unknown modes fall back to observe, never enforce", () => {
    expect(parseGateMode(undefined)).toBe("observe");
    expect(parseGateMode("ENFORCE")).toBe("enforce");
    expect(parseGateMode("strict")).toBe("observe");
  });
});

describe("stop hook escalation", () => {
  test("retries up to three failed rounds, then escalates", () => {
    expect([0, 1, 2, 3].map((n) => decideStop(n))).toEqual(["retry", "retry", "retry", "escalate"]);
  });
});

describe("check planning", () => {
  test("full mode mirrors CI, cheapest first", () => {
    expect(planChecks(false, [], exists).map((c) => c.name)).toEqual([
      "format",
      "lint",
      "typecheck",
      "test",
      "smoke",
    ]);
  });

  test("quick mode runs the changed module's tests plus cross-cutting suites", () => {
    expect(relatedTests(["src/github/memory.ts"], exists)).toEqual([
      "test/agentContract.test.ts",
      "test/memory.test.ts",
      "test/properties.test.ts",
    ]);
    const names = planChecks(true, ["src/github/memory.ts"], exists).map((c) => c.name);
    expect(names).toEqual(["format", "lint", "typecheck", "test (related)"]);
    const testCheck = planChecks(true, ["src/github/memory.ts"], exists).at(-1)!;
    expect(testCheck.cmd).toContain("./test/memory.test.ts");
  });

  test("quick mode adds smoke and the full suite when dependencies change", () => {
    expect(relatedTests(["bun.lock"], exists)).toBeUndefined();
    const names = planChecks(true, ["package.json"], exists).map((c) => c.name);
    expect(names).toEqual(["format", "lint", "typecheck", "test", "smoke"]);
  });

  test("docs-only diffs do not count as code", () => {
    expect(touchesCode(["README.md", "docs/security.md"])).toBe(false);
    expect(touchesCode(["README.md", "src/index.ts"])).toBe(true);
  });
});

describe("verification stamp", () => {
  test("is fresh only for the exact tree, and quick never satisfies full", () => {
    const stamp: Stamp = { fingerprint: "abc", mode: "quick", checks: [], at: "" };
    expect(isFresh(stamp, "abc", "quick")).toBe(true);
    expect(isFresh(stamp, "abc", "full")).toBe(false);
    expect(isFresh({ ...stamp, mode: "full" }, "abc", "full")).toBe(true);
    expect(isFresh(stamp, "abd", "quick")).toBe(false);
    expect(isFresh(undefined, "abc", "quick")).toBe(false);
  });

  test("fingerprint changes with tracked edits and untracked files, not with staging", () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-fp-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      });
    try {
      git("init", "-q");
      writeFileSync(join(dir, "a.txt"), "one\n");
      git("add", ".");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
      const clean = fingerprint(dir);

      writeFileSync(join(dir, "a.txt"), "two\n");
      const edited = fingerprint(dir);
      expect(edited).not.toBe(clean);
      git("add", "a.txt");
      expect(fingerprint(dir)).toBe(edited);

      writeFileSync(join(dir, "new.txt"), "x");
      const withUntracked = fingerprint(dir);
      expect(withUntracked).not.toBe(edited);
      writeFileSync(join(dir, "new.txt"), "y");
      expect(fingerprint(dir)).not.toBe(withUntracked);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("REVIEW.md checklist", () => {
  const items = parseChecklist(readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8"));
  // Tracked plus untracked-but-not-ignored: the files a commit could contain.
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);

  test("parses every item with a trigger, a check and a why", () => {
    expect(items.length).toBeGreaterThanOrEqual(10);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    for (const item of items) {
      expect(item.triggers.length).toBeGreaterThan(0);
      expect(item.body).toContain("**Check:**");
      expect(item.body).toContain("**Why:**");
    }
  });

  test("every trigger still matches a file (prune stale items)", () => {
    for (const item of items) {
      for (const trigger of item.triggers) {
        expect({
          item: item.id,
          trigger,
          matches: findProtectedPaths(files, [trigger]).length > 0,
        }).toEqual({ item: item.id, trigger, matches: true });
      }
    }
  });

  test("a diff selects only the items it triggers", () => {
    const ids = matchChecklist(items, ["src/agent/model.ts"]).map((i) => i.id);
    expect(ids).toEqual(["R1"]);
    expect(matchChecklist(items, ["README.md"])).toEqual([]);
  });
});
