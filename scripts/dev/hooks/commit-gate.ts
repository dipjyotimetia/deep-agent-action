/**
 * Claude Code PreToolUse hook for Bash: gate `git commit` on a passing
 * `bun run verify` of the exact working tree being committed.
 *
 * DEEP_AGENT_VERIFY_GATE selects the mode:
 *   off      never checks
 *   observe  (default) logs what enforce would block to .git/deep-agent-verify-gate.log,
 *            so false positives surface before the gate blocks anyone
 *   enforce  blocks; a `Verified-By: none (<reason>)` trailer is the escape
 *            hatch, and after two blocks in a session the next commit goes through
 *
 * Never prints an "allow" decision: that would bypass Claude Code's own
 * permission prompt. Exit 0 defers to it; exit 2 blocks.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  declaresUnverified,
  decideCommit,
  fingerprint,
  gitStatePath,
  isFresh,
  isGitCommit,
  parseGateMode,
  readJson,
  type Stamp,
} from "../lib.js";

const payload = (() => {
  try {
    return JSON.parse(readFileSync(0, "utf8")) as {
      session_id?: string;
      tool_input?: { command?: string };
    };
  } catch {
    return {};
  }
})();

const command = payload.tool_input?.command ?? "";
const mode = parseGateMode(process.env.DEEP_AGENT_VERIFY_GATE);
if (mode === "off" || !isGitCommit(command)) process.exit(0);

const blocksPath = gitStatePath("deep-agent-gate-blocks.json");
const saved = readJson(blocksPath) as { sessionId?: string; blocks: number } | undefined;
const priorBlocks = saved && saved.sessionId === payload.session_id ? saved.blocks : 0;

const decision = decideCommit({
  mode,
  verified: isFresh(
    readJson(gitStatePath("deep-agent-verify.json")) as Stamp | undefined,
    fingerprint(),
    "full",
  ),
  declaredUnverified: declaresUnverified(command),
  priorBlocks,
});

if (decision.action === "allow") process.exit(0);

appendFileSync(
  gitStatePath("deep-agent-verify-gate.log"),
  `${new Date().toISOString()} ${mode} ${decision.action} session=${payload.session_id ?? "?"} ` +
    `${JSON.stringify(command.slice(0, 200))}\n`,
);

if (decision.action === "block") {
  writeFileSync(
    blocksPath,
    JSON.stringify({ sessionId: payload.session_id, blocks: priorBlocks + 1 }),
  );
  console.error(decision.reason);
  process.exit(2);
}
