# REVIEW.md

What a reviewer of this repository, human or agent, should focus on. Tests and CI
already cover formatting, types, lint, unit behavior and provider loading, so don't
spend review effort there. Spend it on the invariants below, which no test can fully
prove and which a plausible-looking diff can quietly break.

**The diff picks the checklist.** Run `bun run checklist` (or read `bun run verify`'s
output) to see which items apply to a change: usually a handful, never all of them.
For each triggered item, confirm the check holds in the diff and say so in the PR,
or explain why it does not apply.

When a reviewer flags something, they should say **why**, naming the item (e.g. "R7:
`assertPublishableChanges` now runs after the push"), so the author does not have to
work it out from the diff. Tag each finding **Important** (a bug this change adds or
worsens), **Nit**, or **Pre-existing** (a bug that was already there: worth reporting,
not the author's to fix in this PR).

## Maintaining this file

- An item needs a **Trigger** (backticked globs matched against changed paths), a
  **Check** and a **Why**. `test/devVerify.test.ts` fails if a trigger no longer
  matches any file, so stale items surface instead of piling up.
- Add an item when a bug escapes review and a diff-readable trigger could have
  caught it, ideally after the same pattern shows up in two PRs. Link the PR or
  issue in **Why**.
- Prune items the code has since made impossible (e.g. a check now enforced by a
  test). Checklists only grow if you let them.
- A change to this file, `scripts/dev/`, `.claude/` or `test/properties.test.ts`
  changes how other changes are judged. Land it in its own PR, never together with
  the code it would judge (R17).

## Checklist

### R1. Provider models use static imports

- **Trigger:** `src/agent/model.ts`, `src/smoke.ts`, `package.json`, `bun.lock`
- **Check:** every chat model is constructed from a static import and passed to
  `createDeepAgent` as an instance, never as a `"provider:model"` string;
  `bun run smoke` passes and lists every provider.
- **Why:** the string path uses LangChain's dynamic `import()`, which fails to
  resolve at runtime on the runner while every unit test still passes.

### R2. Permissions reach every agent

- **Trigger:** `src/agent/createAgent.ts`, `src/agent/policy.ts`, `src/agent/subagents.ts`
- **Check:** `permissions` is passed to `createDeepAgent` itself, with
  `PERMISSION_FLOOR` first; no rule is moved into custom filesystem middleware only.
- **Why:** declarative subagents inherit only the top-level `permissions`, so a rule
  placed elsewhere silently does not apply to them, and `.deepagents` or `.git`
  becomes writable.

### R3. Todo middleware stays in implement mode only

- **Trigger:** `src/agent/createAgent.ts`, `src/agent/stream.ts`, `src/flows/review.ts`
- **Check:** `todoListMiddleware()` is present for implement mode and absent from
  review mode.
- **Why:** `write_todos`, comment progress, `@agent resume` and the stall guard depend
  on it; in review mode a second `afterModel` hook breaks `toolStrategy`'s retry.

### R4. Harness artifacts never land in the checkout

- **Trigger:** `src/agent/createAgent.ts`, `src/agent/policy.ts`, `src/github/ops.ts`
- **Check:** `artifactRoutes` still sends evicted tool results and summarized history
  to a temp directory.
- **Why:** those writes bypass permissions; inside the checkout, `git add -A` would
  publish them.

### R5. The shell environment is an allow-list

- **Trigger:** `src/agent/env.ts`, `src/agent/shellExec.ts`
- **Check:** no secret-bearing variable name is added to the allow-list; docs and
  comments do not describe the local shell as secret-free or sandboxed.
- **Why:** allow-listed interpreters on the runner can read the action's secrets
  through `/proc`; only the Docker sandbox isolates the shell.

### R6. The command guardrail cannot be weakened

- **Trigger:** `src/agent/shellGuard.ts`, `src/config.ts`, `src/config/repoConfig.ts`
- **Check:** `loadConfig` still merges `DEFAULT_DENIED_COMMANDS`; repo config still
  supports only `system_prompt`; command substitution, `.git` and `/proc` access stay
  refused; the property tests in `test/properties.test.ts` were not loosened.
- **Why:** execution policy is workflow-owned. A repository (possibly a fork) must
  never be able to widen what the agent's shell may run.

### R7. Landing order is preserved

- **Trigger:** `src/flows/shared.ts`, `src/flows/implement.ts`, `src/github/ops.ts`, `src/github/graphqlCommit.ts`
- **Check:** `landChangesForRun` still runs `ShellRunner.terminateAll`,
  `restoreGitTrust`, `flattenAgentCommits`, `assertPublishableChanges`, then lands;
  every git call goes through `runGit`.
- **Why:** assume the agent tampered with the checkout. A live shell, a planted hook
  or config, or a protected path slipping through each turns into a published change.

### R8. A fork head stays untrusted

- **Trigger:** `src/github/fork.ts`, `src/github/context.ts`, `src/index.ts`, `src/flows/*.ts`
- **Check:** fork heads are fetched via `refs/pull/N/head`, always land as a
  proposal, and their `.deepagents` guidance and repo `system_prompt` are ignored.
- **Why:** a fork controls its branch name and its files; trusting either hands the
  fork author the agent's token and prompt.

### R9. `shell_sandbox: auto` refuses outside input without an image

- **Trigger:** `src/flows/shared.ts`, `src/github/fork.ts`, `src/config.ts`
- **Check:** `untrustedInputReason` still blocks runs driven by outside input unless a
  sandbox image is set; no new event path skips it.
- **Why:** this is the only thing standing between a prompt-injected issue and the
  runner's secrets.

### R10. No interrupts, checkpointer or store

- **Trigger:** `src/agent/createAgent.ts`, `src/agent/stream.ts`, `src/flows/implement.ts`
- **Check:** no checkpointer, store or `interrupt_on` is introduced; resume still
  starts a fresh run seeded from sticky-comment memory.
- **Why:** the runner is ephemeral and cannot resume a graph; a checkpointer would
  appear to work in tests and lose state in production.

### R11. Review mode never posts an empty or unsafe review

- **Trigger:** `src/github/review.ts`, `src/flows/review.ts`, `src/agent/prompt.ts`
- **Check:** a run without a structured response fails visibly; auto-applied
  suggestions target only contained, non-symlink regular files in GitHub's
  changed-file list.
- **Why:** an empty review reads as approval, and a suggestion outside the changed
  files can rewrite arbitrary repository content.

### R12. Older sticky comments still parse

- **Trigger:** `src/github/memory.ts`, `src/github/comments.ts`, `src/github/text.ts`
- **Check:** new memory fields are optional and parsed defensively; a comment written
  by the previous release still yields its turns; truncation never cuts the memory
  block.
- **Why:** `@agent resume` reads comments written by whatever version ran last. A
  required field turns every existing thread's memory into `[]`.

### R13. Inputs, outputs and docs stay in sync

- **Trigger:** `action.yml`, `src/config.ts`, `src/outputs.ts`, `src/types.ts`
- **Check:** each input is declared in `action.yml`, parsed in `loadConfig`, and
  documented in `README.md` and `docs/configuration.md`; outputs likewise.
- **Why:** an input missing from `action.yml` is silently empty at runtime.

### R14. Workflows stay least-privilege

- **Trigger:** `.github/workflows/**`, `examples/**`
- **Check:** third-party actions are pinned to a full SHA; `permissions` are minimal
  per job; untrusted event text (titles, bodies, branch names) never appears inside a
  `run:` script via `${{ }}`.
- **Why:** these files run with repository secrets; examples are copied verbatim into
  users' repositories.

### R15. Dependency changes are proven to load

- **Trigger:** `package.json`, `bun.lock`
- **Check:** `bun run smoke` and `bun audit` pass; `overrides` were not dropped.
- **Why:** provider packages can fail to load only at runtime, and overrides pin
  transitive security fixes.

### R16. Graph behavior relied on is pinned by the contract test

- **Trigger:** `src/agent/createAgent.ts`, `src/agent/stream.ts`, `src/agent/subagents.ts`, `src/agent/policy.ts`
- **Check:** any new reliance on deepagents or LangGraph behavior is covered in
  `test/agentContract.test.ts`, which drives the real graph.
- **Why:** mocked-stream tests cannot notice when an upstream release changes what
  the harness provides.

### R17. The verifier is not changed by the change it judges

- **Trigger:** `REVIEW.md`, `CLAUDE.md`, `scripts/dev/**`, `.claude/**`, `test/properties.test.ts`, `.github/workflows/ci.yml`
- **Check:** the PR changes only the verification layer, or only code; no test,
  property or check is loosened in the same PR as the code that would fail it.
- **Why:** a change that can edit its own check can always pass it.
