/**
 * Local verification layer for contributors and coding agents working on this
 * repository (not part of the shipped action). The pure functions here back
 * `scripts/dev/verify.ts`, the diff-triggered checklist and the Claude Code
 * hooks in `.claude/settings.json`; they are unit-tested in
 * `test/devVerify.test.ts`.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findProtectedPaths } from "../../src/github/protectedPaths.js";

export const REPO_ROOT = join(import.meta.dir, "..", "..");

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export interface Check {
  name: string;
  cmd: [string, ...string[]];
  env?: Record<string, string>;
}

/** Env that keeps git-touching tests hermetic, as CI does. */
const HERMETIC_GIT = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

/** Paths whose change can break provider loading: the smoke check guards these. */
const SMOKE_TRIGGERS = new Set(["package.json", "bun.lock", "src/agent/model.ts", "src/smoke.ts"]);

/** Any change here can affect the code CI checks. Docs-only diffs skip verification. */
const CODE_GLOBS = [
  "src/**",
  "test/**",
  "scripts/**",
  "package.json",
  "bun.lock",
  "tsconfig.json",
  ".oxlintrc.json",
  ".prettierrc.json",
  "action.yml",
];

export function touchesCode(files: string[]): boolean {
  return findProtectedPaths(files, CODE_GLOBS).length > 0;
}

/**
 * Test files that exercise the changed files. A changed test runs itself; a
 * changed `src/<dir>/<name>.ts` runs `test/<name>.test.ts` if it exists. The
 * agent contract and property suites run whenever any source changes, because
 * they cut across modules. Returns `undefined` when the whole suite is needed.
 */
export function relatedTests(
  files: string[],
  exists: (p: string) => boolean,
): string[] | undefined {
  if (files.some((f) => ["package.json", "bun.lock", "tsconfig.json"].includes(f))) {
    return undefined;
  }
  const tests = new Set<string>();
  for (const file of files) {
    if (/^test\/.+\.test\.ts$/.test(file)) tests.add(file);
    const src = /^(?:src|scripts)\/(?:.+\/)?([^/]+)\.ts$/.exec(file);
    if (src) {
      const candidate = `test/${src[1]}.test.ts`;
      if (exists(candidate)) tests.add(candidate);
    }
    if (file.startsWith("scripts/dev/")) tests.add("test/devVerify.test.ts");
    if (file === "action.yml") tests.add("test/actionMetadata.test.ts");
  }
  if (files.some((f) => f.startsWith("src/"))) {
    tests.add("test/agentContract.test.ts");
    tests.add("test/properties.test.ts");
  }
  return [...tests].filter(exists).toSorted();
}

/**
 * The checks to run, cheapest first so a failure surfaces in seconds. `quick`
 * narrows tests to the changed files and runs smoke only when dependencies or
 * the model factory changed; the full run mirrors CI (minus `bun audit` and the
 * Docker sandbox tests, which need the network and a Docker daemon).
 */
export function planChecks(
  quick: boolean,
  changed: string[],
  exists: (p: string) => boolean,
): Check[] {
  const checks: Check[] = [
    { name: "format", cmd: ["bun", "run", "format:check"] },
    { name: "lint", cmd: ["bun", "run", "lint"] },
    { name: "typecheck", cmd: ["bun", "run", "typecheck"] },
  ];
  const tests = quick ? relatedTests(changed, exists) : undefined;
  if (tests === undefined) {
    checks.push({ name: "test", cmd: ["bun", "test", "--parallel"], env: HERMETIC_GIT });
  } else if (tests.length) {
    // `./` makes bun treat each as a path, not a name filter.
    const paths = tests.map((t) => `./${t}`);
    checks.push({ name: "test (related)", cmd: ["bun", "test", ...paths], env: HERMETIC_GIT });
  }
  if (!quick || changed.some((f) => SMOKE_TRIGGERS.has(f))) {
    checks.push({ name: "smoke", cmd: ["bun", "run", "smoke"] });
  }
  return checks;
}

// ---------------------------------------------------------------------------
// Working-tree fingerprint and verification stamp
// ---------------------------------------------------------------------------

function git(args: string[], cwd = REPO_ROOT): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** Files changed relative to HEAD, staged or not, plus untracked files. */
export function changedFiles(cwd = REPO_ROOT): string[] {
  const tracked = git(["diff", "--name-only", "HEAD"], cwd).split("\n");
  const untracked = git(["ls-files", "--others", "--exclude-standard"], cwd).split("\n");
  return [...new Set([...tracked, ...untracked].filter(Boolean))].toSorted();
}

/**
 * A hash of exactly what would be committed from this working tree: HEAD, the
 * diff against it, and every untracked file's content. Any edit after a
 * verification run changes it, so a stale stamp is detectable.
 */
export function fingerprint(cwd = REPO_ROOT): string {
  const hash = createHash("sha256");
  hash.update(git(["rev-parse", "HEAD"], cwd));
  hash.update(git(["diff", "HEAD", "--binary", "--no-ext-diff"], cwd));
  for (const file of git(["ls-files", "--others", "--exclude-standard", "-z"], cwd)
    .split("\0")
    .filter(Boolean)
    .toSorted()) {
    hash.update(`\0${file}\0`);
    const path = join(cwd, file);
    if (existsSync(path)) hash.update(readFileSync(path));
  }
  return hash.digest("hex");
}

export interface Stamp {
  fingerprint: string;
  mode: "full" | "quick";
  checks: string[];
  at: string;
}

/** State lives under `.git/`, so it can never be committed or published. */
export function gitStatePath(name: string, cwd = REPO_ROOT): string {
  return join(cwd, git(["rev-parse", "--git-path", name], cwd).trim());
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** True when `stamp` proves a full verification of exactly this tree. */
export function isFresh(
  stamp: Stamp | undefined,
  current: string,
  need: "full" | "quick",
): boolean {
  if (!stamp || stamp.fingerprint !== current) return false;
  return need === "quick" || stamp.mode === "full";
}

// ---------------------------------------------------------------------------
// Commit gate
// ---------------------------------------------------------------------------

export type GateMode = "off" | "observe" | "enforce";

export function parseGateMode(raw: string | undefined): GateMode {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "off" || v === "enforce" ? v : "observe";
}

/**
 * Does this shell line run `git commit`? Checks each `;`/`&&`/`||`/`|`
 * segment, skipping env assignments and git's global options (`-C dir`,
 * `-c k=v`, `--no-pager`), so `git -C x commit` counts and `git log --grep
 * commit` or `echo git commit` do not.
 */
export function isGitCommit(command: string): boolean {
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? "")) i++;
    if (words[i] !== "git") continue;
    i++;
    while (i < words.length && words[i]?.startsWith("-")) {
      i += words[i] === "-C" || words[i] === "-c" ? 2 : 1;
    }
    if (words[i] === "commit") return true;
  }
  return false;
}

/** The documented escape hatch: the commit message says why it is unverified. */
export function declaresUnverified(command: string): boolean {
  return /Verified-By:\s*none\b/i.test(command);
}

export interface GateDecision {
  action: "allow" | "log" | "block";
  reason?: string;
}

/**
 * Decide on a `git commit`. Enforce mode blocks an unverified commit at most
 * `maxBlocks` times per session, then lets the next one through, so a broken
 * gate can never wedge a session.
 */
export function decideCommit(input: {
  mode: GateMode;
  verified: boolean;
  declaredUnverified: boolean;
  priorBlocks: number;
  maxBlocks?: number;
}): GateDecision {
  if (input.mode === "off" || input.verified || input.declaredUnverified) {
    return { action: "allow" };
  }
  const reason =
    "No passing `bun run verify` for the current working tree. Run it, fix what fails, " +
    "then commit with a `Verified-By: bun run verify` trailer. If the change genuinely " +
    "cannot be verified, say why in a `Verified-By: none (<reason>)` trailer instead.";
  if (input.mode === "observe") return { action: "log", reason };
  if (input.priorBlocks >= (input.maxBlocks ?? 2)) {
    return { action: "log", reason: `let through after ${input.priorBlocks} blocks: ${reason}` };
  }
  return { action: "block", reason };
}

// ---------------------------------------------------------------------------
// Stop-hook escalation
// ---------------------------------------------------------------------------

/** After this many failed verification rounds, stop and hand over to a human. */
export const MAX_FIX_ROUNDS = 3;

export function decideStop(failedRounds: number, maxRounds = MAX_FIX_ROUNDS): "retry" | "escalate" {
  return failedRounds < maxRounds ? "retry" : "escalate";
}

/** Last `lines` lines of output: enough context to act on, small enough for a hook reason. */
export function tail(text: string, lines = 40): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

// ---------------------------------------------------------------------------
// Diff-triggered reliability checklist (REVIEW.md)
// ---------------------------------------------------------------------------

export interface ChecklistItem {
  id: string;
  title: string;
  triggers: string[];
  body: string;
}

/**
 * Parse REVIEW.md's checklist: each `### Rn. Title` section carries a
 * `**Trigger:**` line of backticked globs, then its Check and Why.
 */
export function parseChecklist(markdown: string): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  const sections = markdown.split(/^### /m).slice(1);
  for (const section of sections) {
    const heading = /^(R\d+)\.\s+(.+)$/m.exec(section);
    if (!heading) continue;
    const [, id = "", title = ""] = heading;
    const triggerLine = /^\s*-\s*\*\*Trigger:\*\*(.+)$/m.exec(section)?.[1] ?? "";
    const triggers = [...triggerLine.matchAll(/`([^`]+)`/g)].flatMap((m) => m[1] ?? []);
    const body = section
      .slice(section.indexOf("\n") + 1)
      .split(/^## /m, 1)
      .join("")
      .trim();
    items.push({ id, title: title.trim(), triggers, body });
  }
  return items;
}

/** Only the items whose trigger matches a changed file: usually a handful. */
export function matchChecklist(items: ChecklistItem[], files: string[]): ChecklistItem[] {
  return items.filter((item) => findProtectedPaths(files, item.triggers).length > 0);
}
