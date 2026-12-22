import * as core from "@actions/core";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { Octokit } from "./client.js";
import type { GitHubContext } from "../types.js";
import { isOwnAuthor, type TrackingAuthor } from "./comments.js";
import type { MemoryTurn } from "./memory.js";
import { truncateBody } from "./text.js";
import { errorMessage } from "../errors.js";

const SEVERITIES = ["critical", "warning", "info"] as const;
export type FindingSeverity = (typeof SEVERITIES)[number];

export interface ReviewFinding {
  path: string;
  line: number;
  /** First line of a multi-line finding; `line` is then the last. */
  startLine?: number;
  body: string;
  /** Optional rank; absent when the agent didn't (or couldn't validly) rank it. */
  severity?: FindingSeverity;
  /** Optional verbatim replacement for the commented line(s), rendered as a GitHub suggestion. */
  suggestion?: string;
}

export interface ReviewResult {
  summary: string;
  findings: ReviewFinding[];
}

/**
 * Schema for one agent-written finding. Coerces at the *element* level (via
 * `z.unknown()`, which accepts non-objects like `null`) to mirror the prior
 * lenient `String(x ?? "")` / `Number(x ?? 0)` behavior: malformed entries
 * become empty/zero and are dropped by the caller's filter rather than failing
 * the surrounding array — so one bad element never discards the whole batch.
 */
const FindingSchema = z.unknown().transform((f): ReviewFinding => {
  const r = (f ?? {}) as {
    path?: unknown;
    line?: unknown;
    start_line?: unknown;
    startLine?: unknown;
    body?: unknown;
    severity?: unknown;
    suggestion?: unknown;
  };
  const line = Number(r.line ?? 0);
  const start = Number(r.start_line ?? r.startLine ?? 0);
  return {
    path: typeof r.path === "string" ? r.path : "",
    line,
    ...(Number.isInteger(start) && start > 0 && start < line ? { startLine: start } : {}),
    body: typeof r.body === "string" ? r.body : "",
    severity: normalizeSeverity(r.severity),
    suggestion: typeof r.suggestion === "string" && r.suggestion.trim() ? r.suggestion : undefined,
  };
});

/** Lenient severity coercion: unknown/malformed values become undefined, never a parse failure. */
function normalizeSeverity(raw: unknown): FindingSeverity | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  return (SEVERITIES as readonly string[]).includes(s) ? (s as FindingSeverity) : undefined;
}

const ReviewResultSchema = z.object({
  summary: z.string().catch(""),
  findings: z.array(FindingSchema).catch([]),
});

/**
 * The shape the review agent must return as its structured response. The harness
 * validates against this and asks the model to retry on a mismatch, so a run
 * either delivers a real review or visibly delivers none.
 */
export const ReviewResponseSchema = z.object({
  summary: z.string().describe("Overall summary of the review."),
  findings: z
    .array(
      z.object({
        path: z.string().min(1).describe("Repository-relative path of the changed file."),
        line: z
          .number()
          .int()
          .min(1)
          .describe("Line number in the new version of the file (the last line of a range)."),
        start_line: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("First line of a multi-line finding, when it spans several lines of the diff."),
        body: z.string().min(1).describe("The review comment."),
        severity: z.enum(SEVERITIES).optional(),
        suggestion: z
          .string()
          .optional()
          .describe("Complete replacement source for the commented line(s)."),
      }),
    )
    .describe("Inline findings; empty when the change looks good."),
});

/** Fetch the changed files (with patches) for the PR under review. */
export async function fetchPrFiles(
  octokit: Octokit,
  ctx: GitHubContext,
): Promise<{ filename: string; patch?: string }[]> {
  if (ctx.entityNumber == null) return [];
  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner: ctx.owner,
    repo: ctx.repo,
    pull_number: ctx.entityNumber,
    per_page: 100,
  });
  return files.map((f) => ({ filename: f.filename, patch: f.patch }));
}

/** Validate/coerce the agent's findings, dropping unusable entries (pure, testable). */
export function parseFindings(raw: unknown): ReviewResult {
  const { summary, findings } = ReviewResultSchema.safeParse(raw ?? {}).data ?? {
    summary: "",
    findings: [],
  };
  return { summary, findings: findings.filter((f) => f.path && f.line > 0 && f.body) };
}

const SEVERITY_PREFIXES: Record<FindingSeverity, string> = {
  critical: "**[Critical]** ",
  warning: "**[Warning]** ",
  info: "**[Info]** ",
};

/**
 * Render one finding's comment body: bold severity prefix, the comment text,
 * and — when the agent proposed a concrete fix — a GitHub `suggestion` fence
 * the reviewer can apply with one click. Pure and testable.
 */
export function formatFindingBody(f: ReviewFinding): string {
  let out = `${f.severity ? SEVERITY_PREFIXES[f.severity] : ""}${f.body}`;
  if (f.suggestion) {
    // A suggestion containing a triple-backtick fence needs a longer outer fence.
    const fence = f.suggestion.includes("```") ? "````" : "```";
    out += `\n\n${fence}suggestion\n${f.suggestion}\n${fence}`;
  }
  return out;
}

/**
 * Apply a finding's single-line `suggestion` as a verbatim replacement of
 * `line` (1-based) in `fileText`. Pure and testable in isolation. Returns the
 * text unchanged if `line` is out of range (the file may have moved since the
 * diff was reviewed).
 */
export function applySuggestion(fileText: string, line: number, suggestion: string): string {
  const lines = fileText.split("\n");
  if (line < 1 || line > lines.length) return fileText;
  lines[line - 1] = suggestion;
  return lines.join("\n");
}

/**
 * Partition findings into those with a directly-applicable single-line
 * `suggestion` and everything else. Within each file, callers must apply
 * `applicable` findings from the highest line number down so earlier edits
 * don't shift the line numbers of edits still pending in the same file.
 */
/** A finding that carries a suggestion and a real line, so it can be auto-applied. */
export type ApplicableFinding = ReviewFinding & { suggestion: string };

export function partitionApplicableFindings(findings: ReviewFinding[]): {
  applicable: ApplicableFinding[];
  unhandled: ReviewFinding[];
} {
  const applicable: ApplicableFinding[] = [];
  const unhandled: ReviewFinding[] = [];
  for (const f of findings) {
    // Only single-line suggestions are applied; a range stays a review comment.
    if (f.suggestion && f.line > 0 && f.startLine == null) {
      applicable.push({ ...f, suggestion: f.suggestion });
    } else unhandled.push(f);
  }
  return { applicable, unhandled };
}

/**
 * Apply every applicable finding's single-line suggestion directly to the
 * files on disk, grouped by path and applied highest-line-first within each
 * file so earlier edits don't invalidate the line numbers of edits still
 * pending in the same file. Findings whose file doesn't exist on disk are
 * moved to `unhandled` instead of applied.
 */
export function applyReviewSuggestions(
  rootDir: string,
  findings: ReviewFinding[],
  changedFiles: ReadonlySet<string>,
): { applied: ReviewFinding[]; unhandled: ReviewFinding[] } {
  const { applicable, unhandled } = partitionApplicableFindings(findings);
  const applied: ReviewFinding[] = [];

  const byPath = new Map<string, ApplicableFinding[]>();
  for (const f of applicable) {
    const bucket = byPath.get(f.path) ?? [];
    bucket.push(f);
    byPath.set(f.path, bucket);
  }

  for (const [path, fileFindings] of byPath) {
    const abs = resolveSafeChangedFile(rootDir, path, changedFiles);
    if (!abs) {
      unhandled.push(...fileFindings);
      continue;
    }
    let text = readFileSync(abs, "utf8");
    const originalLineCount = text.split("\n").length;
    let changed = false;
    for (const f of fileFindings.toSorted((a, b) => b.line - a.line)) {
      if (f.line > originalLineCount) {
        unhandled.push(f);
        continue;
      }
      text = applySuggestion(text, f.line, f.suggestion);
      applied.push(f);
      changed = true;
    }
    if (changed) writeFileSync(abs, text, "utf8");
  }

  return { applied, unhandled };
}

/**
 * Resolve an agent-provided path only when it names an actual changed file
 * contained by the checkout. Realpath containment also rejects escapes through
 * symlinked parents; the final lstat rejects a symlink as the target itself.
 */
function resolveSafeChangedFile(
  rootDir: string,
  proposedPath: string,
  changedFiles: ReadonlySet<string>,
): string | undefined {
  if (
    !changedFiles.has(proposedPath) ||
    isAbsolute(proposedPath) ||
    proposedPath.includes("\\") ||
    proposedPath === "." ||
    posix.normalize(proposedPath) !== proposedPath
  ) {
    return undefined;
  }

  try {
    const realRoot = realpathSync(rootDir);
    const candidate = resolve(realRoot, proposedPath);
    if (!isContained(realRoot, candidate)) return undefined;

    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;

    const realCandidate = realpathSync(candidate);
    return isContained(realRoot, realCandidate) ? realCandidate : undefined;
  } catch {
    return undefined;
  }
}

function isContained(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/**
 * Lines of the new file version that GitHub accepts a RIGHT-side review comment
 * on: added and context lines inside the patch's hunks. Pure.
 */
export function commentableLines(patch: string | undefined): Set<number> {
  const lines = new Set<number>();
  if (!patch) return lines;
  let next = 0;
  let inHunk = false;
  for (const raw of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || raw.startsWith("-") || raw.startsWith("\\") || raw === "") continue;
    if (raw.startsWith("+") || raw.startsWith(" ")) lines.add(next++);
  }
  return lines;
}

/**
 * Split findings into those GitHub will accept as inline comments (every line
 * they cover is in the diff) and those that must be folded into the review body.
 * One out-of-diff line would otherwise make GitHub reject the whole review. Pure.
 */
export function partitionCommentable(
  findings: ReviewFinding[],
  files: { filename: string; patch?: string }[],
): { inline: ReviewFinding[]; folded: ReviewFinding[] } {
  const byPath = new Map(files.map((f) => [f.filename, commentableLines(f.patch)]));
  const inline: ReviewFinding[] = [];
  const folded: ReviewFinding[] = [];
  for (const f of findings) {
    const ok = byPath.get(f.path);
    const first = f.startLine ?? f.line;
    let covered = ok != null;
    for (let n = first; covered && n <= f.line; n++) covered = ok?.has(n) ?? false;
    (covered ? inline : folded).push(f);
  }
  return { inline, folded };
}

function foldedList(findings: ReviewFinding[]): string[] {
  return findings.map((f) => {
    const where = f.startLine ? `${f.path}:${f.startLine}-${f.line}` : `${f.path}:${f.line}`;
    return `- \`${where}\` — ${truncateBody(formatFindingBody(f))}`;
  });
}

/**
 * Post a review with inline comments. If GitHub rejects the inline comments
 * (e.g. a line that isn't part of the diff), fall back to a single review whose
 * body folds the findings in, so feedback is never lost.
 */
export async function postReview(
  octokit: Octokit,
  ctx: GitHubContext,
  result: ReviewResult,
  files: { filename: string; patch?: string }[],
): Promise<void> {
  if (ctx.entityNumber == null) return;
  const base = { owner: ctx.owner, repo: ctx.repo, pull_number: ctx.entityNumber };
  const summary = result.summary || "Deep Agent review.";
  const { inline, folded } = partitionCommentable(result.findings, files);
  const withFolded = (items: ReviewFinding[]) =>
    items.length
      ? [summary, "", "**Findings outside the diff:**", "", ...foldedList(items)].join("\n")
      : summary;

  if (inline.length === 0) {
    await octokit.rest.pulls.createReview({
      ...base,
      event: "COMMENT",
      body: truncateBody(withFolded(folded)),
    });
    return;
  }

  try {
    await octokit.rest.pulls.createReview({
      ...base,
      event: "COMMENT",
      body: truncateBody(withFolded(folded)),
      comments: inline.map((f) => ({
        path: f.path,
        line: f.line,
        side: "RIGHT" as const,
        ...(f.startLine ? { start_line: f.startLine, start_side: "RIGHT" as const } : {}),
        body: truncateBody(formatFindingBody(f)),
      })),
    });
  } catch (err) {
    core.warning(
      `Inline review comments rejected; posting a summary instead: ${errorMessage(err)}`,
    );
    await octokit.rest.pulls.createReview({
      ...base,
      event: "COMMENT",
      body: truncateBody(withFolded([...inline, ...folded])),
    });
  }
}

/** Pure: the head commit the most recent review turn on this PR covered, if any. */
export function lastReviewedSha(turns: MemoryTurn[]): string | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const sha = turns[i]?.reviewedSha;
    if (sha) return sha;
  }
  return undefined;
}

/**
 * Files changed between two commits, or undefined when GitHub can't compare
 * them (a force-push dropped the old head), in which case the caller reviews
 * the whole PR again.
 */
export async function filesChangedSince(
  octokit: Octokit,
  ctx: GitHubContext,
  base: string,
  head: string,
): Promise<Set<string> | undefined> {
  try {
    const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
      owner: ctx.owner,
      repo: ctx.repo,
      basehead: `${base}...${head}`,
    });
    if (data.status === "diverged" || data.status === "behind") return undefined;
    return new Set((data.files ?? []).map((f) => f.filename));
  } catch {
    return undefined;
  }
}

/** A posted inline review comment's location. */
export interface CommentLocation {
  path: string;
  line: number;
}

/**
 * Inline comments this action already left on the PR that still apply to the
 * current diff (GitHub nulls `line` once the code moves). Best effort.
 */
export async function fetchOwnReviewComments(
  octokit: Octokit,
  ctx: GitHubContext,
  author: TrackingAuthor,
): Promise<CommentLocation[]> {
  if (ctx.entityNumber == null) return [];
  try {
    const comments = await octokit.paginate(octokit.rest.pulls.listReviewComments, {
      owner: ctx.owner,
      repo: ctx.repo,
      pull_number: ctx.entityNumber,
      per_page: 100,
    });
    return comments
      .filter((c) => isOwnAuthor(c.user, author))
      .flatMap((c) => (c.line == null ? [] : [{ path: c.path, line: c.line }]));
  } catch {
    return [];
  }
}

/** Pure: drop findings at a location this action already commented on. */
export function dropAlreadyCommented(
  findings: ReviewFinding[],
  existing: CommentLocation[],
): ReviewFinding[] {
  const seen = new Set(existing.map((c) => `${c.path}:${c.line}`));
  return findings.filter((f) => !seen.has(`${f.path}:${f.line}`));
}
