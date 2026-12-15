# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

Runtime is **Bun** (pinned in `action.yml`). There is **no build/bundle step** — the action runs `src/index.ts` directly via `bun run`. Never create or commit a `dist/`.

CI (`.github/workflows/ci.yml`) runs typecheck → lint → format:check → test → smoke on every push/PR. `bun run verify` runs the same checks locally (see Verification below).

**The smoke check is not optional.** `bun run smoke` instantiates every provider model and exits without any network call. It exists to catch the one class of bug that source-run unit tests cannot: provider packages failing to load. Run it after touching dependencies or `src/agent/model.ts`.

## Verification

"Done" means there is evidence the change works. The `verify` skill (`.claude/skills/verify/SKILL.md`) is the full procedure; the rules:

- **Run `bun run verify` before every commit and PR.** It runs what CI runs, cheapest first, and prints the `REVIEW.md` checklist items your diff triggers; confirm each one. Use `bun run verify --quick` while iterating.
- **Behavior changes need end-to-end evidence**, not just a unit test of the changed function: `test/agentContract.test.ts` for graph behavior, a real temp git repo for landing, `bun run smoke` for providers. A new test must fail before the fix.
- **Pure logic with an invariant gets a property** in `test/properties.test.ts` (fast-check, fixed seed; `FC_SEED`/`FC_RUNS` to explore).
- **Stamp commits** with a `Verified-By: bun run verify` trailer, or `Verified-By: none (<reason>)` when it truly cannot be verified locally.
- **Never weaken a check to get green**: no `.skip`, loosened assertions, sleeps, or retry-until-pass. A test you cannot de-flake: report it; delete it only with the user's agreement and record why.
- **Don't edit the verifier in the same change as the code it judges.** `REVIEW.md`, `scripts/dev/`, `.claude/`, `test/properties.test.ts` and CI changes land on their own (REVIEW.md R17).
- **Three strikes, then escalate.** After three rounds failing the same check, stop and hand it to the user with what you tried.
- **Turn misses into prevention.** When a bug escapes, add a `REVIEW.md` item (diff-readable trigger, check, why) or a test; prune items the code has made impossible.

Hooks in `.claude/settings.json` back these up. A Stop hook runs `verify --quick` on a changed tree and sends failures back, at most three rounds, then escalates. A `git commit` gate checks for a fresh full verify stamp; it runs in **observe** mode (logs to `.git/deep-agent-verify-gate.log`). Set `DEEP_AGENT_VERIFY_GATE=enforce` to block, or `off`; `DEEP_AGENT_STOP_VERIFY=off` disables the Stop hook.

## Architecture

### Control-plane pipeline (`src/index.ts`, `src/flows/`)

`run()` in `index.ts` gates the event, then hands off to `flows/implement.ts` or `flows/review.ts`; `flows/shared.ts` holds what they share (streaming, comment mirroring, landing). The agent is sandwiched between gating (before) and landing (after); both are done by this control plane, never by the model.

### Engine seam (`src/engine/`)

Flows talk to the agent only through `AgentEngine` (`engine/types.ts`), chosen by the `engine` input from the registry in `engine/index.ts`. `deepagents` is the only engine; it owns model construction (with `fallback_model`), MCP, and the agent loop. A new engine must keep the invariants in `docs/engines.md`: above all, every command goes through the control plane's `ShellRunner`, and the engine never lands anything.

### Agent assembly (`src/agent/`)

`recursionLimit` defaults to 150 as a run-level ceiling; the harness's own default (10,000) would let a confused agent run far longer.

### Critical constraints (these are the easy things to break)

- **Static model imports are mandatory.** `agent/model.ts` constructs each LangChain chat model with a *static* import and hands the instance to `createDeepAgent`. Do **not** refactor this to pass a `"provider:model"` string — that path uses LangChain's dynamic `import()`, which fails to resolve at runtime. The smoke check guards this.
- **Pass `permissions` to `createDeepAgent` itself.** Declarative subagents inherit the top-level `permissions` argument, not rules given to a custom filesystem middleware. `PERMISSION_FLOOR` (`policy.ts`) keeps `.deepagents` read-only and `.git` out of reach, ahead of all custom rules.
- **Todos are opt-in upstream.** `todoListMiddleware()` must stay in implement mode: `write_todos`, comment progress, `@agent resume`, and the stall guard depend on it. Keep it out of review mode: two `afterModel` hooks break `toolStrategy`'s retry (a langchain bug, see the comment in `createAgent.ts`).
- **Harness artifacts must not reach the checkout.** Evicted tool results and summarized history are written straight through the backend, bypassing permissions. `artifactRoutes` sends them to a temp directory; without it `git add -A` publishes them.
- **Only the Docker sandbox isolates the shell and stdio MCP servers.** `agent/env.ts` is an *allow-list* that keeps secrets out of the shell's environment (don't add secret-bearing names), and `shellGuard.ts` is a guardrail, but on the runner, allow-listed interpreters can read the action's secrets through `/proc` on Linux. `shell_sandbox: auto` therefore refuses runs driven by outside input (`untrustedInputReason`) unless an image is set; don't weaken that check, and don't describe the local shell as secret-free or sandboxed.
- **The built-in command deny-list cannot be weakened.** `loadConfig` always merges `DEFAULT_DENIED_COMMANDS` (`config.ts`), and execution policy is workflow-owned: `.github/deep-agent.yml` supports only `system_prompt`. `shellGuard.ts` enforces allow/deny per quote-aware segment, refuses command substitution, `.git`, and `/proc` access, and reserves `git` commit/push/config-style subcommands for the control plane.
- **The agent never lands anything; assume it tampered with the checkout.** Commit/branch/push/PR operations live in `github/ops.ts`, using the scoped token via `execFileSync` (no shell). Never call git around `runGit`, which disables hooks and fsmonitor, ignores user-level config, and strips secrets from the environment. `landChangesForRun` must run in this order: terminate the shell (`ShellRunner.terminateAll`), `restoreGitTrust`, `flattenAgentCommits`, `assertPublishableChanges`, then land.
- **A fork head is untrusted input.** `isUntrustedPrHead` means: fetch through `refs/pull/N/head`, never its branch name; always land as a proposal; ignore its `.deepagents` guidance and repo `system_prompt`.
- **Deepagents repository guidance is intentionally narrow.** Only `.deepagents/AGENTS.md` and `.deepagents/skills/` are discovered, and issue/PR text stays in a separate user-message data section.
- **No interrupts, checkpointer, or store.** The runner is ephemeral and cannot resume a graph. `@agent resume` starts a fresh run seeded from sticky-comment memory. `thread_id` is only an identifier here.
- **ESM with explicit `.js` import extensions.** Source is `.ts` but imports use `.js` (e.g. `from "./config.js"`). Keep this when adding imports.

### Review mode

The review agent has a plain filesystem backend, so no shell exists, and only read/search tools. It returns findings as a validated structured response (`ReviewResponseSchema`, `toolStrategy`), which `reviewFromResult` turns into the review. A run with no structured response fails visibly; it never posts an empty review. Auto-applied suggestions must target contained, non-symlink regular files in GitHub's changed-file list. Editing review behavior usually means touching `agent/createAgent.ts`, the review system prompt (`agent/prompt.ts`), `github/review.ts`, and `flows/review.ts`.

## Making changes

- **Tests** are one `*.test.ts` per module under `test/`, Bun's runner, no network. Prefer extracting pure functions and testing those (see `normalizeModel`, `checkContainsTrigger`, `evaluateCommand`, `estimateCostUsd`).
- **`test/agentContract.test.ts` drives the real deepagents graph** with a scripted model. Add to it whenever you rely on harness behavior: mocked-stream tests cannot notice when an upstream release changes what the harness provides. Live Docker tests in `test/shellExec.test.ts` and `test/mcp.test.ts` run when `DEEP_AGENT_DOCKER_TEST_IMAGE` and `DEEP_AGENT_DOCKER_TEST_NODE_IMAGE` are set (CI sets them).

Deeper detail — full file map, the live E2E harness (`.github/workflows/e2e.yml`), and the threat model — is in `CONTRIBUTING.md` and `docs/` (`configuration.md`, `providers.md`, `security.md`, `troubleshooting.md`).

<!-- OPENWIKI:START -->

## OpenWiki

This repository uses OpenWiki for recurring code documentation. Start with `openwiki/quickstart.md`, then follow its links to architecture, workflows, domain concepts, operations, integrations, testing guidance, and source maps.

The scheduled OpenWiki GitHub Actions workflow refreshes the repository wiki. Do not hand-edit generated OpenWiki pages unless explicitly asked; prefer updating source code/docs and letting OpenWiki regenerate.

<!-- OPENWIKI:END -->
