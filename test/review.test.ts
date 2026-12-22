import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseFindings,
  formatFindingBody,
  applySuggestion,
  partitionApplicableFindings,
  applyReviewSuggestions,
  commentableLines,
  partitionCommentable,
  postReview,
  lastReviewedSha,
  filesChangedSince,
  fetchOwnReviewComments,
  dropAlreadyCommented,
} from "../src/github/review.js";
import { makeContext, mockOctokit } from "./mockContext.js";

describe("parseFindings", () => {
  test("parses well-formed findings", () => {
    const r = parseFindings({
      summary: "Looks mostly good.",
      findings: [
        { path: "src/a.ts", line: 12, body: "Off-by-one here." },
        { path: "src/b.ts", line: 3, body: "Unused import." },
      ],
    });
    expect(r.summary).toBe("Looks mostly good.");
    expect(r.findings).toHaveLength(2);
    expect(r.findings[0]).toEqual({ path: "src/a.ts", line: 12, body: "Off-by-one here." });
  });

  test("drops incomplete findings", () => {
    const r = parseFindings({
      findings: [
        { path: "src/a.ts", line: 0, body: "no line" },
        { path: "", line: 5, body: "no path" },
        { path: "src/c.ts", line: 9, body: "" },
        { path: "src/d.ts", line: 4, body: "valid" },
      ],
    });
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.path).toBe("src/d.ts");
  });

  test("tolerates missing/garbage input", () => {
    expect(parseFindings(null)).toEqual({ summary: "", findings: [] });
    expect(parseFindings({ findings: "nope" })).toEqual({ summary: "", findings: [] });
  });

  test("salvages valid findings around a malformed (non-object) element", () => {
    const r = parseFindings({ findings: [null, 42, { path: "a.ts", line: 1, body: "x" }] });
    expect(r.findings).toEqual([{ path: "a.ts", line: 1, body: "x" }]);
  });

  test("accepts valid severities, normalizing case", () => {
    const r = parseFindings({
      findings: [
        { path: "a.ts", line: 1, body: "x", severity: "critical" },
        { path: "b.ts", line: 2, body: "y", severity: "WARNING" },
        { path: "c.ts", line: 3, body: "z", severity: " info " },
      ],
    });
    expect(r.findings.map((f) => f.severity)).toEqual(["critical", "warning", "info"]);
  });

  test("drops an invalid severity without dropping the finding", () => {
    const r = parseFindings({
      findings: [
        { path: "a.ts", line: 1, body: "x", severity: "blocker" },
        { path: "b.ts", line: 2, body: "y", severity: 42 },
      ],
    });
    expect(r.findings).toHaveLength(2);
    expect(r.findings.every((f) => f.severity === undefined)).toBe(true);
  });

  test("keeps a non-empty string suggestion, discards empty/non-string ones", () => {
    const r = parseFindings({
      findings: [
        { path: "a.ts", line: 1, body: "x", suggestion: "const y = 1;" },
        { path: "b.ts", line: 2, body: "y", suggestion: "   " },
        { path: "c.ts", line: 3, body: "z", suggestion: 42 },
      ],
    });
    expect(r.findings[0]!.suggestion).toBe("const y = 1;");
    expect(r.findings[1]!.suggestion).toBeUndefined();
    expect(r.findings[2]!.suggestion).toBeUndefined();
  });
});

describe("formatFindingBody", () => {
  test("renders a bold severity prefix per level, none when unset", () => {
    expect(formatFindingBody({ path: "a", line: 1, body: "b", severity: "critical" })).toBe(
      "**[Critical]** b",
    );
    expect(formatFindingBody({ path: "a", line: 1, body: "b", severity: "warning" })).toBe(
      "**[Warning]** b",
    );
    expect(formatFindingBody({ path: "a", line: 1, body: "b", severity: "info" })).toBe(
      "**[Info]** b",
    );
    expect(formatFindingBody({ path: "a", line: 1, body: "b" })).toBe("b");
  });

  test("appends a GitHub suggestion fence when a suggestion is present", () => {
    const out = formatFindingBody({
      path: "a.ts",
      line: 1,
      body: "Off-by-one.",
      suggestion: "for (let i = 0; i < n; i++) {",
    });
    expect(out).toBe("Off-by-one.\n\n```suggestion\nfor (let i = 0; i < n; i++) {\n```");
  });

  test("uses a longer outer fence when the suggestion itself contains ```", () => {
    const out = formatFindingBody({
      path: "README.md",
      line: 1,
      body: "Fix the fence.",
      suggestion: "```js\nconsole.log(1);\n```",
    });
    expect(out).toContain("````suggestion\n");
    expect(out.endsWith("````")).toBe(true);
  });
});

describe("applySuggestion", () => {
  test("replaces the given 1-based line verbatim", () => {
    expect(applySuggestion("a\nb\nc", 2, "B")).toBe("a\nB\nc");
  });

  test("returns the text unchanged when the line is out of range", () => {
    expect(applySuggestion("a\nb", 5, "X")).toBe("a\nb");
    expect(applySuggestion("a\nb", 0, "X")).toBe("a\nb");
  });
});

describe("partitionApplicableFindings", () => {
  test("splits findings with a usable suggestion from those without", () => {
    const withSuggestion = { path: "a.ts", line: 1, body: "x", suggestion: "const a = 1;" };
    const noSuggestion = { path: "b.ts", line: 2, body: "y" };
    const badLine = { path: "c.ts", line: 0, body: "z", suggestion: "ignored, bad line" };
    const { applicable, unhandled } = partitionApplicableFindings([
      withSuggestion,
      noSuggestion,
      badLine,
    ]);
    expect(applicable).toEqual([withSuggestion]);
    expect(unhandled).toEqual([noSuggestion, badLine]);
  });
});

describe("applyReviewSuggestions", () => {
  function withTempFile(contents: string, fn: (rootDir: string, relPath: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "deep-agent-review-"));
    const relPath = "src/foo.ts";
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, relPath), contents);
    fn(dir, relPath);
  }

  test("applies suggestions highest-line-first so earlier edits don't shift pending line numbers", () => {
    withTempFile("line1\nline2\nline3\n", (dir, relPath) => {
      const findings = [
        { path: relPath, line: 1, body: "fix 1", suggestion: "LINE1" },
        { path: relPath, line: 3, body: "fix 3", suggestion: "LINE3" },
      ];
      const { applied, unhandled } = applyReviewSuggestions(dir, findings, new Set([relPath]));
      expect(applied).toHaveLength(2);
      expect(unhandled).toHaveLength(0);
      expect(readFileSync(join(dir, relPath), "utf8")).toBe("LINE1\nline2\nLINE3\n");
    });
  });

  test("moves findings for a missing file to unhandled instead of applying", () => {
    const dir = mkdtempSync(join(tmpdir(), "deep-agent-review-"));
    const findings = [{ path: "does/not/exist.ts", line: 1, body: "x", suggestion: "y" }];
    const { applied, unhandled } = applyReviewSuggestions(
      dir,
      findings,
      new Set(["does/not/exist.ts"]),
    );
    expect(applied).toHaveLength(0);
    expect(unhandled).toEqual(findings);
  });

  test("findings without a suggestion are always unhandled", () => {
    const dir = mkdtempSync(join(tmpdir(), "deep-agent-review-"));
    const findings = [{ path: "a.ts", line: 1, body: "x" }];
    const { applied, unhandled } = applyReviewSuggestions(dir, findings, new Set(["a.ts"]));
    expect(applied).toHaveLength(0);
    expect(unhandled).toEqual(findings);
  });

  test("keeps an out-of-range suggestion unhandled instead of reporting it as applied", () => {
    withTempFile("only line\n", (dir, relPath) => {
      const findings = [{ path: relPath, line: 8, body: "stale line", suggestion: "replacement" }];
      const { applied, unhandled } = applyReviewSuggestions(dir, findings, new Set([relPath]));

      expect(applied).toEqual([]);
      expect(unhandled).toEqual(findings);
      expect(readFileSync(join(dir, relPath), "utf8")).toBe("only line\n");
    });
  });

  test("does not apply a suggestion to an existing file outside the PR changed-file set", () => {
    withTempFile("original\n", (dir, relPath) => {
      const findings = [{ path: relPath, line: 1, body: "x", suggestion: "tampered" }];
      const { applied, unhandled } = applyReviewSuggestions(dir, findings, new Set(["src/b.ts"]));

      expect(applied).toEqual([]);
      expect(unhandled).toEqual(findings);
      expect(readFileSync(join(dir, relPath), "utf8")).toBe("original\n");
    });
  });

  test("rejects traversal and absolute paths even if they appear in the allow-set", () => {
    const parent = mkdtempSync(join(tmpdir(), "deep-agent-review-parent-"));
    const rootDir = join(parent, "repo");
    mkdirSync(rootDir);
    const outside = join(parent, "outside.ts");
    writeFileSync(outside, "outside\n");
    const findings = [
      { path: "../outside.ts", line: 1, body: "traversal", suggestion: "tampered" },
      { path: outside, line: 1, body: "absolute", suggestion: "tampered" },
    ];

    const { applied, unhandled } = applyReviewSuggestions(
      rootDir,
      findings,
      new Set(findings.map((f) => f.path)),
    );

    expect(applied).toEqual([]);
    expect(unhandled).toEqual(findings);
    expect(readFileSync(outside, "utf8")).toBe("outside\n");
  });

  test("rejects symlinks and non-regular files", () => {
    const parent = mkdtempSync(join(tmpdir(), "deep-agent-review-parent-"));
    const rootDir = join(parent, "repo");
    mkdirSync(join(rootDir, "src"), { recursive: true });
    const outside = join(parent, "outside.ts");
    writeFileSync(outside, "outside\n");
    symlinkSync(outside, join(rootDir, "src", "link.ts"));
    mkdirSync(join(rootDir, "src", "directory"));
    const findings = [
      { path: "src/link.ts", line: 1, body: "symlink", suggestion: "tampered" },
      { path: "src/directory", line: 1, body: "directory", suggestion: "tampered" },
    ];

    const { applied, unhandled } = applyReviewSuggestions(
      rootDir,
      findings,
      new Set(findings.map((f) => f.path)),
    );

    expect(applied).toEqual([]);
    expect(unhandled).toEqual(findings);
    expect(readFileSync(outside, "utf8")).toBe("outside\n");
  });
});

describe("commentable lines", () => {
  const patch = [
    "@@ -1,3 +1,4 @@",
    " keep",
    "-old",
    "+new",
    "+added",
    " tail",
    "@@ -20,2 +21,2 @@",
    " ctx",
    "+late",
    "\\ No newline at end of file",
  ].join("\n");

  test("covers added and context lines of every hunk, never removed ones", () => {
    expect([...commentableLines(patch)].toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 21, 22]);
    expect(commentableLines(undefined).size).toBe(0);
  });

  test("findings outside the diff are folded, the rest stay inline", () => {
    const files = [{ filename: "a.ts", patch }, { filename: "big.bin" }];
    const { inline, folded } = partitionCommentable(
      [
        { path: "a.ts", line: 2, body: "in diff" },
        { path: "a.ts", line: 10, body: "between hunks" },
        { path: "a.ts", startLine: 2, line: 4, body: "range in diff" },
        { path: "a.ts", startLine: 4, line: 21, body: "range across a gap" },
        { path: "big.bin", line: 1, body: "no patch" },
        { path: "other.ts", line: 1, body: "not changed" },
      ],
      files,
    );
    expect(inline.map((f) => f.body)).toEqual(["in diff", "range in diff"]);
    expect(folded.map((f) => f.body)).toEqual([
      "between hunks",
      "range across a gap",
      "no patch",
      "not changed",
    ]);
  });
});

describe("postReview", () => {
  const patch = "@@ -1,1 +1,2 @@\n ctx\n+new";
  const ctx = makeContext({ isPR: true, entityNumber: 7 });

  test("one out-of-diff finding no longer drops the other inline comments", async () => {
    const calls: any[] = [];
    const octokit = mockOctokit({
      pulls: { createReview: async (args: any) => calls.push(args) },
    });
    await postReview(
      octokit,
      ctx,
      {
        summary: "S",
        findings: [
          { path: "a.ts", line: 2, body: "inline one" },
          { path: "a.ts", startLine: 1, line: 2, body: "range" },
          { path: "a.ts", line: 99, body: "outside" },
        ],
      },
      [{ filename: "a.ts", patch }],
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].comments.map((c: any) => c.body)).toEqual(["inline one", "range"]);
    expect(calls[0].comments[1]).toMatchObject({ start_line: 1, start_side: "RIGHT", line: 2 });
    expect(calls[0].body).toContain("a.ts:99");
  });

  test("falls back to a summary-only review when GitHub still rejects the comments", async () => {
    const calls: any[] = [];
    const octokit = mockOctokit({
      pulls: {
        createReview: async (args: any) => {
          calls.push(args);
          if (args.comments) throw new Error("Unprocessable Entity");
        },
      },
    });
    await postReview(
      octokit,
      ctx,
      { summary: "S", findings: [{ path: "a.ts", line: 2, body: "x" }] },
      [{ filename: "a.ts", patch }],
    );
    expect(calls).toHaveLength(2);
    expect(calls[1].comments).toBeUndefined();
    expect(calls[1].body).toContain("a.ts:2");
  });
});

describe("multi-line findings", () => {
  test("start_line is kept only when it precedes line", () => {
    const { findings } = parseFindings({
      summary: "",
      findings: [
        { path: "a", line: 5, start_line: 3, body: "range" },
        { path: "a", line: 5, start_line: 5, body: "same" },
        { path: "a", line: 5, start_line: 9, body: "backwards" },
      ],
    });
    expect(findings.map((f) => f.startLine)).toEqual([3, undefined, undefined]);
  });

  test("a range suggestion is never auto-applied", () => {
    const { applicable, unhandled } = partitionApplicableFindings([
      { path: "a", line: 5, startLine: 3, body: "r", suggestion: "x" },
    ]);
    expect(applicable).toHaveLength(0);
    expect(unhandled).toHaveLength(1);
  });
});

describe("incremental review helpers", () => {
  test("lastReviewedSha finds the most recent reviewed commit", () => {
    expect(lastReviewedSha([])).toBeUndefined();
    expect(
      lastReviewedSha([
        { instruction: "a", summary: "", reviewedSha: "1111111" },
        { instruction: "b", summary: "" },
        { instruction: "c", summary: "", reviewedSha: "2222222" },
        { instruction: "d", summary: "" },
      ]),
    ).toBe("2222222");
  });

  test("filesChangedSince falls back to a full review when GitHub can't compare", async () => {
    const ctx = makeContext({ isPR: true, entityNumber: 7 });
    const compare = (result: () => Promise<any>) =>
      mockOctokit({ repos: { compareCommitsWithBasehead: result } });
    expect(
      await filesChangedSince(
        compare(async () => ({ data: { status: "ahead", files: [{ filename: "x" }] } })),
        ctx,
        "a",
        "b",
      ),
    ).toEqual(new Set(["x"]));
    expect(
      await filesChangedSince(
        compare(async () => ({ data: { status: "diverged", files: [] } })),
        ctx,
        "a",
        "b",
      ),
    ).toBeUndefined();
    expect(
      await filesChangedSince(
        compare(async () => {
          throw new Error("404");
        }),
        ctx,
        "a",
        "b",
      ),
    ).toBeUndefined();
  });

  test("only this action's still-current inline comments count as already said", async () => {
    const octokit = {
      rest: {
        pulls: {
          listReviewComments: async () => ({
            data: [
              { path: "a", line: 1, user: { login: "github-actions[bot]" } },
              { path: "a", line: null, user: { login: "github-actions[bot]" } },
              { path: "a", line: 3, user: { login: "alice" } },
            ],
          }),
        },
      },
      paginate: async (fn: any, params: unknown) => (await fn(params)).data,
    };
    const own = await fetchOwnReviewComments(octokit as any, makeContext({ entityNumber: 7 }), {
      login: "github-actions[bot]",
    });
    expect(own).toEqual([{ path: "a", line: 1 }]);
    expect(
      dropAlreadyCommented(
        [
          { path: "a", line: 1, body: "dup" },
          { path: "a", line: 3, body: "keep" },
        ],
        own,
      ).map((f) => f.body),
    ).toEqual(["keep"]);
  });
});
