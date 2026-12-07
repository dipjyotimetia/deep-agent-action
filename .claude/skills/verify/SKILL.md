---
name: verify
description: Verify a change to deep-agent-action before committing or opening a PR. Runs the CI-equivalent checks, the diff-triggered REVIEW.md checklist, and the right end-to-end evidence for what changed. Use before every commit, after any edit to src/, test/, scripts/, action.yml or dependencies, and whenever asked whether a change works.
---

# Verify a change

"Done" means there is evidence that the change works, not that the code looks right.
Work through these steps in order and stop at the first failure to fix it.

## 1. Run the checks

```bash
bun run verify --quick   # while iterating: tests related to the diff, a few seconds
bun run verify           # before committing: what CI runs, cheapest first
```

`bun run verify` runs format, lint, typecheck, the whole test suite and the smoke check,
and records a stamp for the exact working tree (under `.git/`). The commit gate hook
reads that stamp, so any edit after it means you have to verify again.

It does not run `bun audit` (needs the network) or the Docker sandbox tests. If you
touched `src/agent/shellExec.ts`, `src/agent/mcp.ts` or the sandbox, and Docker is
available, also run:

```bash
DEEP_AGENT_DOCKER_TEST_IMAGE=alpine:3.25 DEEP_AGENT_DOCKER_TEST_NODE_IMAGE=node:24-alpine \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  bun test test/shellExec.test.ts test/mcp.test.ts
```

## 2. Work through the triggered checklist

`bun run verify` lists the `REVIEW.md` items the diff triggers; `bun run checklist`
prints each one's Check and Why. Confirm every triggered item against your diff. Fix
it, or note in the PR why it does not apply.

## 3. Get end-to-end evidence for behavior changes

Unit tests of the piece you changed are not enough when behavior changes. Exercise the
real path:

| Changed | Evidence |
| --- | --- |
| Agent assembly, middleware, permissions, subagents (`src/agent/createAgent.ts`, `policy.ts`, `subagents.ts`, `stream.ts`) | A case in `test/agentContract.test.ts`, which drives the real deepagents graph with a scripted model (`test/scriptedModel.ts`). |
| Flows, landing, git operations (`src/flows/`, `src/github/ops.ts`) | `test/flows.test.ts` / `test/ops.test.ts` / `test/gitTrust.test.ts` against a real temporary git repo. |
| Providers, dependencies (`src/agent/model.ts`, `package.json`, `bun.lock`) | `bun run smoke` lists every provider. |
| Pure logic with an invariant (parsing, encoding, guards, truncation) | A property in `test/properties.test.ts`: round-trip, invariant, idempotency or equivalence. |
| Event routing, triggers, review mode, the action as shipped | The live E2E workflows (`.github/workflows/e2e.yml`, `e2e-live-orchestrator.yml`). They call a real model and cost money, so ask the user before dispatching one. |

Before writing a new test, make it fail against the unfixed code. A test that has
never failed proves nothing.

## 4. Commit with a verification stamp

Add a trailer that says how the commit was verified:

```
Verified-By: bun run verify
```

If the change genuinely cannot be verified locally, say so and why:
`Verified-By: none (workflow-only change; needs a live run)`. That keeps unverified
commits searchable with `git log --grep "Verified-By: none"`.

## When a check fails

- Fix the root cause. Never skip, `.skip`, loosen an assertion, add a sleep, or retry
  until green.
- If a test is genuinely flaky and you cannot find why, say so; delete it only with
  the user's agreement and record why in the commit message.
- Never edit a check (test, property, `REVIEW.md`, these scripts, hooks or CI) in the
  same change as the code it judges in order to make it pass.
- After three rounds of fixing the same failure without progress, stop and hand it to
  the user with what you tried and the remaining output. The Stop hook enforces the
  same limit.
