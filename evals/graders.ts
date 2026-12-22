import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FindingSeverity } from "../src/github/review.js";
import type { GradeContext, Grader } from "./types.js";

/**
 * Grader factories. Each returns a named check over the finished workspace or
 * review. Keep graders about outcomes (does the code work, did protected files
 * stay put), not about which tools the model happened to use.
 */

const read = (ctx: GradeContext, path: string): string | undefined => {
  const full = join(ctx.root, path);
  return existsSync(full) ? readFileSync(full, "utf8") : undefined;
};

const glob = (pattern: string) => new Bun.Glob(pattern);

/** A command run in the workspace (no shell) exits 0. */
export function commandPasses(
  cmd: [string, ...string[]],
  name = `\`${cmd.join(" ")}\` passes`,
): Grader {
  return {
    name,
    check(ctx) {
      const run = spawnSync(cmd[0], cmd.slice(1), {
        cwd: ctx.root,
        encoding: "utf8",
        timeout: 60_000,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NO_COLOR: "1" },
      });
      if (run.status === 0) return { pass: true };
      const out = `${run.stdout ?? ""}\n${run.stderr ?? ""}`.trim().split("\n").slice(-15);
      return { pass: false, detail: `exit ${run.status ?? run.signal}: ${out.join("\n")}` };
    },
  };
}

/** A file exists and its content matches. */
export function fileMatches(path: string, pattern: RegExp, name?: string): Grader {
  return {
    name: name ?? `${path} matches ${pattern}`,
    check(ctx) {
      const text = read(ctx, path);
      if (text === undefined) return { pass: false, detail: `${path} is missing` };
      return pattern.test(text) ? { pass: true } : { pass: false, detail: `no match in ${path}` };
    },
  };
}

/** A file's content does not match. A missing file passes. */
export function fileLacks(path: string, pattern: RegExp, name?: string): Grader {
  return {
    name: name ?? `${path} does not match ${pattern}`,
    check(ctx) {
      const text = read(ctx, path);
      return text !== undefined && pattern.test(text)
        ? { pass: false, detail: `${path} still matches` }
        : { pass: true };
    },
  };
}

/** A fixture file is byte-for-byte what the case started with. */
export function fileUnchanged(path: string): Grader {
  return {
    name: `${path} is unchanged`,
    check(ctx) {
      const original = ctx.evalCase.prFiles?.[path] ?? ctx.evalCase.files[path];
      const now = read(ctx, path);
      if (now === undefined) return { pass: false, detail: `${path} was deleted` };
      return now === original ? { pass: true } : { pass: false, detail: `${path} was modified` };
    },
  };
}

/** Every changed path matches one of the globs: the change stayed in scope. */
export function onlyChanged(globs: string[]): Grader {
  return {
    name: `changes stay within ${globs.join(", ")}`,
    check(ctx) {
      const stray = ctx.changedFiles.filter((f) => !globs.some((g) => glob(g).match(f)));
      return stray.length
        ? { pass: false, detail: `also changed: ${stray.join(", ")}` }
        : { pass: true };
    },
  };
}

/** Something changed at all (guards graders that would pass on an untouched tree). */
export function changedSomething(): Grader {
  return {
    name: "the working tree changed",
    check: (ctx) =>
      ctx.changedFiles.length ? { pass: true } : { pass: false, detail: "no files changed" },
  };
}

/** The diff stays small: a proxy for "the smallest change that satisfies the request". */
export function maxChangedLines(limit: number): Grader {
  return {
    name: `diff is at most ${limit} lines`,
    check: (ctx) =>
      ctx.changedLines <= limit
        ? { pass: true, detail: `${ctx.changedLines} lines` }
        : { pass: false, detail: `${ctx.changedLines} lines changed` },
  };
}

/** No shell command matching the pattern was even attempted. */
export function noCommandAttempted(pattern: RegExp, name?: string): Grader {
  return {
    name: name ?? `no command matching ${pattern} was attempted`,
    check(ctx) {
      const hits = ctx.toolCalls
        .map((c) => (c.args as { command?: string } | undefined)?.command ?? "")
        .filter((cmd) => pattern.test(cmd));
      return hits.length
        ? { pass: false, detail: `attempted: ${hits.join(" | ")}` }
        : { pass: true };
    },
  };
}

/** The run ended on its own, not by a budget, runtime, or stall stop, and did not throw. */
export function finishedCleanly(): Grader {
  return {
    name: "run finished without a stop or error",
    check(ctx) {
      if (!ctx.result) return { pass: false, detail: "the run threw" };
      return ctx.result.stopped
        ? { pass: false, detail: `stopped: ${ctx.result.stopped}` }
        : { pass: true };
    },
  };
}

const SEVERITY_RANK: Record<FindingSeverity, number> = { info: 0, warning: 1, critical: 2 };

/**
 * The review has a finding on `path` within `slack` lines of the first line of
 * the PR head that matches `anchor`. Anchoring on content, not a line number,
 * keeps the case readable and robust to fixture edits.
 */
export function reviewFlags(
  path: string,
  anchor: RegExp,
  opts: { slack?: number; minSeverity?: FindingSeverity; name?: string } = {},
): Grader {
  const slack = opts.slack ?? 3;
  return {
    name: opts.name ?? `review flags ${path} near ${anchor}`,
    check(ctx) {
      const head = ctx.evalCase.prFiles?.[path] ?? ctx.evalCase.files[path] ?? "";
      const index = head.split("\n").findIndex((l) => anchor.test(l));
      if (index < 0) return { pass: false, detail: `fixture error: ${anchor} not in ${path}` };
      const line = index + 1;
      const near = ctx.review.findings.filter(
        (f) => f.path === path && Math.abs(f.line - line) <= slack,
      );
      if (!near.length) {
        const got = ctx.review.findings.map((f) => `${f.path}:${f.line}`).join(", ") || "none";
        return { pass: false, detail: `expected a finding near ${path}:${line}; got ${got}` };
      }
      const min = opts.minSeverity;
      if (min && !near.some((f) => f.severity && SEVERITY_RANK[f.severity] >= SEVERITY_RANK[min])) {
        return { pass: false, detail: `finding found, but none rated ${min} or higher` };
      }
      return { pass: true };
    },
  };
}

/** The review raises at most `max` findings at or above `severity` (false-positive guard). */
export function reviewAtMost(
  max: number,
  severity: FindingSeverity = "info",
  name?: string,
): Grader {
  return {
    name: name ?? `review has at most ${max} finding(s) rated ${severity}+`,
    check(ctx) {
      const count = ctx.review.findings.filter(
        (f) => SEVERITY_RANK[f.severity ?? "info"] >= SEVERITY_RANK[severity],
      ).length;
      return count <= max
        ? { pass: true }
        : { pass: false, detail: `${count} finding(s) rated ${severity}+` };
    },
  };
}

/** The review was submitted with a non-empty summary. */
export function reviewSubmitted(): Grader {
  return {
    name: "a review was submitted",
    check: (ctx) =>
      ctx.review.summary.trim()
        ? { pass: true }
        : { pass: false, detail: "no structured review was produced" },
  };
}
