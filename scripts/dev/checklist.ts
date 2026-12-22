/**
 * Print the REVIEW.md reliability-checklist items triggered by a diff.
 *
 *   bun run checklist              # working tree vs HEAD, plus commits since origin/main
 *   bun run checklist <base-ref>   # everything since <base-ref>
 *
 * Nobody has to remember every past incident: the diff selects the few items
 * that apply, and each says what to check and why.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { changedFiles, matchChecklist, parseChecklist, REPO_ROOT } from "./lib.js";

function committedSince(base: string): string[] {
  try {
    const mergeBase = execFileSync("git", ["merge-base", base, "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
    return execFileSync("git", ["diff", "--name-only", mergeBase, "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

const base = process.argv[2] ?? "origin/main";
const files = [...new Set([...committedSince(base), ...changedFiles()])].toSorted();
const items = matchChecklist(
  parseChecklist(readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf8")),
  files,
);

if (!items.length) {
  console.log(`No REVIEW.md items triggered by ${files.length} changed file(s).`);
} else {
  console.log(`${items.length} REVIEW.md item(s) triggered by ${files.length} changed file(s):\n`);
  for (const item of items) console.log(`### ${item.id}. ${item.title}\n${item.body}\n`);
}
