/**
 * One command that says whether the working tree is ready to commit.
 *
 *   bun run verify            # full: everything CI runs locally, cheapest first
 *   bun run verify --quick    # inner loop: tests related to the diff only
 *   bun run verify --keep-going   # run every check even after a failure
 *
 * On success it records a stamp (under .git/, never committed) tied to the
 * exact working tree, which the commit gate and the Stop hook read. It then
 * prints the REVIEW.md checklist items this diff triggers: the checks no
 * automated test can make for you.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  changedFiles,
  fingerprint,
  gitStatePath,
  matchChecklist,
  parseChecklist,
  planChecks,
  REPO_ROOT,
  type Stamp,
  tail,
} from "./lib.js";

const args = new Set(process.argv.slice(2));
const quick = args.has("--quick");
const keepGoing = args.has("--keep-going");

const changed = changedFiles();
const checks = planChecks(quick, changed, (p) => existsSync(join(REPO_ROOT, p)));
const before = fingerprint();

const failures: string[] = [];
for (const check of checks) {
  const started = performance.now();
  const result = spawnSync(check.cmd[0]!, check.cmd.slice(1), {
    cwd: REPO_ROOT,
    env: { ...process.env, ...check.env },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const secs = ((performance.now() - started) / 1000).toFixed(1);
  if (result.status === 0) {
    console.log(`✓ ${check.name} (${secs}s)`);
    continue;
  }
  failures.push(check.name);
  console.log(`✗ ${check.name} (${secs}s): ${check.cmd.join(" ")}`);
  console.log(tail(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, 60));
  if (!keepGoing) break;
}

if (failures.length) {
  console.log(`\nverify FAILED: ${failures.join(", ")}`);
  console.log(
    "Fix the root cause. Do not skip, loosen or retry-until-green a failing check; " +
      "see CLAUDE.md › Verification.",
  );
  process.exit(1);
}

// A check that rewrote files (it should not) would make the stamp a lie.
const after = fingerprint();
if (after !== before) {
  console.log("\nverify FAILED: the working tree changed while checks ran.");
  process.exit(1);
}

const stamp: Stamp = {
  fingerprint: after,
  mode: quick ? "quick" : "full",
  checks: checks.map((c) => c.name),
  at: new Date().toISOString(),
};
writeFileSync(gitStatePath("deep-agent-verify.json"), `${JSON.stringify(stamp, null, 2)}\n`);
console.log(`\nverify ${stamp.mode} OK (${stamp.checks.join(", ")})`);
if (!quick) console.log("Commit trailer: Verified-By: bun run verify");

const reviewPath = join(REPO_ROOT, "REVIEW.md");
if (existsSync(reviewPath)) {
  const items = matchChecklist(parseChecklist(readFileSync(reviewPath, "utf8")), changed);
  if (items.length) {
    console.log(`\nREVIEW.md items triggered by this diff (${items.length}); confirm each:`);
    for (const item of items) console.log(`  ${item.id}. ${item.title}`);
    console.log("Details: bun run checklist");
  }
}
