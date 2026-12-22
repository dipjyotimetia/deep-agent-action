/**
 * Claude Code Stop hook: before Claude finishes, run quick verification on a
 * changed tree. A failure sends Claude back to fix it, at most MAX_FIX_ROUNDS
 * times per session; after that it stops and tells the human, rather than
 * looping or papering over the failure.
 *
 * Reads the hook payload on stdin; prints a hook decision on stdout.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  changedFiles,
  decideStop,
  fingerprint,
  gitStatePath,
  isFresh,
  MAX_FIX_ROUNDS,
  readJson,
  REPO_ROOT,
  type Stamp,
  tail,
  touchesCode,
} from "../lib.js";

interface Rounds {
  sessionId?: string;
  failed: number;
}

const payload = (() => {
  try {
    return JSON.parse(readFileSync(0, "utf8")) as { session_id?: string };
  } catch {
    return {};
  }
})();

if (process.env.DEEP_AGENT_STOP_VERIFY === "off" || !touchesCode(changedFiles())) process.exit(0);

const roundsPath = gitStatePath("deep-agent-stop-rounds.json");
const resetRounds = () =>
  writeFileSync(roundsPath, JSON.stringify({ sessionId: payload.session_id, failed: 0 }));

const stamp = readJson(gitStatePath("deep-agent-verify.json")) as Stamp | undefined;
if (isFresh(stamp, fingerprint(), "quick")) {
  resetRounds();
  process.exit(0);
}

const saved = readJson(roundsPath) as Rounds | undefined;
const rounds: Rounds =
  saved && saved.sessionId === payload.session_id
    ? saved
    : { sessionId: payload.session_id, failed: 0 };

const result = spawnSync("bun", ["run", "scripts/dev/verify.ts", "--quick"], {
  cwd: REPO_ROOT,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});

if (result.status === 0) {
  resetRounds();
  process.exit(0);
}

rounds.failed++;
writeFileSync(roundsPath, JSON.stringify(rounds));
const output = tail(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, 50);

if (decideStop(rounds.failed - 1) === "retry") {
  console.log(
    JSON.stringify({
      decision: "block",
      reason:
        `Quick verification failed (round ${rounds.failed} of ${MAX_FIX_ROUNDS}). ` +
        "Fix the root cause before finishing; do not skip, loosen or retry a check until it " +
        `passes.\n\n${output}`,
    }),
  );
} else {
  console.log(
    JSON.stringify({
      systemMessage:
        `Verification still fails after ${MAX_FIX_ROUNDS} fix rounds; escalating to you ` +
        "instead of retrying. Run `bun run verify` to see the failure.",
    }),
  );
}
