# Recipes

Ready-made setups for common ways to use Deep Agent Action. Each recipe says when to use it, gives the workflow (or the part that differs from the [Quickstart](../README.md#quickstart)), and lists what to watch for. Full, commented workflow files are in [`examples/`](../examples/); every input is described in [configuration.md](configuration.md).

All recipes assume a `PROVIDER_API_KEY` secret and the default model. To use another provider, change `model:` (see [providers.md](providers.md)). Before you roll a recipe out, you can measure how well a model handles this kind of work with the [eval suite](../evals/README.md).

| # | Recipe | Trigger | Lands changes? |
| --- | --- | --- | --- |
| 1 | [Issue to pull request on demand](#1-issue-to-pull-request-on-demand) | `@agent` on an issue | Draft PR |
| 2 | [Label-driven backlog](#2-label-driven-backlog) | A label on an issue | Draft PR |
| 3 | [Assign issues to the agent](#3-assign-issues-to-the-agent) | Assigning a user | Draft PR |
| 4 | [Automatic review on every pull request](#4-automatic-review-on-every-pull-request) | PR opened / pushed | No (comments) |
| 5 | [Review and apply the obvious fixes](#5-review-and-apply-the-obvious-fixes) | `@agent review and fix` | Proposed branch |
| 6 | [Focused reviews](#6-focused-reviews-security-performance-tests) | `@agent review for …` | No (comments) |
| 7 | [Fix CI when it breaks](#7-fix-ci-when-it-breaks) | `workflow_run` failure | Draft PR |
| 8 | [Weekly security audit](#8-weekly-security-audit) | Schedule | Draft PR |
| 9 | [Changelog, docs and dependency upkeep](#9-changelog-docs-and-dependency-upkeep) | Schedule / manual | Draft PR |
| 10 | [Cheap triage of new issues](#10-cheap-triage-of-new-issues) | Issue opened | Labels / comment |
| 11 | [Different models for different jobs](#11-different-models-for-different-jobs) | Any | — |
| 12 | [A self-hosted or local model](#12-a-self-hosted-or-local-model) | Any | — |
| 13 | [A locked-down setup for sensitive repositories](#13-a-locked-down-setup-for-sensitive-repositories) | Any | Draft PR |
| 14 | [Accept work on fork pull requests](#14-accept-work-on-fork-pull-requests) | Maintainer label | Proposed branch |
| 15 | [Agent PRs that run your CI, with verified commits](#15-agent-prs-that-run-your-ci-with-verified-commits) | Any | Draft PR |
| 16 | [Teach the agent your repository](#16-teach-the-agent-your-repository) | — | — |
| 17 | [Specialist subagents with MCP tools](#17-specialist-subagents-with-mcp-tools) | Any | Draft PR |
| 18 | [Chain the result into other steps](#18-chain-the-result-into-other-steps) | Any | — |
| 19 | [Pick a model with evals before rollout](#19-pick-a-model-with-evals-before-rollout) | Manual | — |

---

## 1. Issue to pull request on demand

**Use when** maintainers want to hand a well-scoped issue to the agent by commenting on it.

This is the [Quickstart](../README.md#quickstart) workflow, or [`examples/agent.yml`](../examples/agent.yml) for a commented version. Comment on an issue:

```text
@agent add input validation to the signup form and a test for it
```

The agent posts a tracking comment with its plan, works, and opens a **draft** PR (`require_push_approval` defaults to `true`). Reply `@agent <follow-up>` on the PR to iterate on the same branch, or `@agent resume` to pick up an unfinished plan.

**Watch for:** enable **Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests"**, or use a GitHub App ([recipe 15](#15-agent-prs-that-run-your-ci-with-verified-commits)).

## 2. Label-driven backlog

**Use when** you triage issues in a board and want "ready for the agent" to be a label, not a comment.

```yaml
on:
  issues:
    types: [labeled]

jobs:
  agent:
    if: github.event.label.name == 'agent'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: dipjyotimetia/deep-agent-action@main
        with:
          auto_run_label: "agent"
          auto_run_default_instruction: "Implement what this issue describes, with tests."
          max_runtime_minutes: "20"
          max_total_tokens: "400000"
        env:
          PROVIDER_API_KEY: ${{ secrets.PROVIDER_API_KEY }}
```

The issue's title and body become the instruction. The person applying the label must pass `allowed_permissions` (write or admin by default), so an outside author cannot trigger a run by asking for the label. Keep the job-level `if:` so other label events don't start a runner at all.

## 3. Assign issues to the agent

**Use when** your team already works by assignment. Create a machine user (for example `deep-agent-bot`) and assign issues to it:

```yaml
on:
  issues:
    types: [assigned]
# …
        with:
          auto_run_assignee: "deep-agent-bot"
```

## 4. Automatic review on every pull request

**Use when** you want a first-pass review on every PR without anyone asking. See [`examples/review.yml`](../examples/review.yml).

```yaml
on:
  pull_request:
    types: [opened, synchronize, ready_for_review]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    if: github.event.pull_request.draft == false
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: dipjyotimetia/deep-agent-action@main
        with:
          auto_review_on: "opened,synchronize,ready_for_review"
          max_runtime_minutes: "10"
          max_total_tokens: "250000"
        env:
          PROVIDER_API_KEY: ${{ secrets.PROVIDER_API_KEY }}
```

Review mode has read and search tools only: no shell and no edit tool, so `contents: read` is enough. Findings arrive as inline comments with a severity (`critical`, `warning`, `info`) and, where a fix is obvious, a one-click suggestion.

**Watch for:** `synchronize` fires on every push. Each one reviews only the files changed since the last reviewed commit (a force-push falls back to a full review), and findings at a line the action already commented on aren't posted again. Large PRs inline only part of the diff into the prompt; the agent reads the remaining files itself. On busy PRs, drop it and let people ask with `@agent review`, or add a `concurrency` group with `cancel-in-progress: true` for review-only workflows.

## 5. Review and apply the obvious fixes

**Use when** you want review comments *and* the trivial fixes applied for you. Comment on a PR:

```text
@agent review and fix
```

Findings with a clean single-line suggestion are applied to the files the PR already changes and landed as a commit (a proposed branch while `require_push_approval` is `true`); everything else stays a comment. This needs the implement-mode permissions (`contents: write`, `pull-requests: write`), so use the [`examples/agent.yml`](../examples/agent.yml) workflow rather than the read-only review one.

## 6. Focused reviews: security, performance, tests

Anything after `review` is passed to the reviewer as the review request:

```text
@agent review for security issues: injection, authz checks, secrets in logs
@agent review only the database migration for locking and rollback safety
@agent review whether the new code paths are covered by tests
```

To make a focus permanent, put it in the repository guidance ([recipe 16](#16-teach-the-agent-your-repository)), e.g. "In reviews, always check that new endpoints call `requireAuth`."

## 7. Fix CI when it breaks

**Use when** a failing build on a same-repository branch should get a proposed fix automatically. See [`examples/fix-ci.yml`](../examples/fix-ci.yml).

```yaml
on:
  workflow_run:
    workflows: ["CI"]
    types: [completed]

permissions:
  contents: write
  pull-requests: write
  actions: read
  issues: write

jobs:
  fix:
    if: github.event.workflow_run.conclusion == 'failure'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          ref: ${{ github.event.workflow_run.head_sha }}
          fetch-depth: 0
      - uses: dipjyotimetia/deep-agent-action@main
        with:
          task: fix-ci
          max_runtime_minutes: "20"
          max_total_tokens: "200000"
        env:
          PROVIDER_API_KEY: ${{ secrets.PROVIDER_API_KEY }}
```

The agent downloads the failed job logs (hence `actions: read`) and proposes a fix. Landing is always approval-gated for `workflow_run`, and fork heads are always refused.

**Watch for:** flaky tests. Say in your repository guidance that the agent must not skip, retry or loosen a test to get green; otherwise a "fix" may do exactly that.

## 8. Weekly security audit

**Use when** you want a regular, low-noise hardening pass: secrets in source, over-broad workflow permissions, obvious injection sinks.

```yaml
on:
  schedule:
    - cron: "17 5 * * 1" # Mondays 05:17 UTC
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write

concurrency:
  group: deep-agent-security-audit
  cancel-in-progress: false

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: dipjyotimetia/deep-agent-action@main
        with:
          task: security-audit
          protected_paths: ".github/CODEOWNERS"
          max_cost_usd: "3.00"
          max_total_tokens: "600000"
        env:
          PROVIDER_API_KEY: ${{ secrets.PROVIDER_API_KEY }}
```

The preset fixes only clear, low-risk problems and leaves anything needing judgment in the PR summary. Note that `.github/workflows/**` is always protected: the agent can *describe* a workflow-permission problem but never publishes a change to a workflow file.

## 9. Changelog, docs and dependency upkeep

Three presets cover routine upkeep; each runs on a schedule or by hand, and a `prompt` overrides the default instruction:

| Preset | Example | What it does |
| --- | --- | --- |
| `task: changelog` | [`changelog.yml`](../examples/changelog.yml) | Updates the changelog from merged work. |
| `task: docs` | [`docs-update.yml`](../examples/docs-update.yml) | Brings README and docs in line with the code. |
| `task: maintenance` | [`scheduled-maintenance.yml`](../examples/scheduled-maintenance.yml) | Small dependency and hygiene PRs. |

Combine them in one workflow with a matrix to get one PR per concern:

```yaml
jobs:
  upkeep:
    strategy:
      fail-fast: false
      max-parallel: 1
      matrix:
        task: [changelog, docs]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: dipjyotimetia/deep-agent-action@main
        with:
          task: ${{ matrix.task }}
          max_runtime_minutes: "15"
        env:
          PROVIDER_API_KEY: ${{ secrets.PROVIDER_API_KEY }}
```

## 10. Cheap triage of new issues

**Use when** issues arrive faster than maintainers can sort them. Triage runs one inexpensive structured classification on each new, unmentioned issue and then labels it, asks for clarification, proposes a PR, or does nothing.

```yaml
on:
  issues:
    types: [opened]
# …
        with:
          enable_triage: "true"
          triage_model: "claude-haiku-5" # a cheaper model than `model`
          triage_allowed_labels: "bug,enhancement,question,docs"
```

Triage never lowers the authorization bar: it acts only when the issue author passes the same checks as a manual mention, and any PR it starts is approval-gated. The lifecycle labels (`triage: …`) must already exist in the repository.

## 11. Different models for different jobs

Reviews are cheaper and more frequent than implementation, so they are a good place for a smaller model. Split by job:

```yaml
jobs:
  review:
    if: github.event.issue.pull_request && startsWith(github.event.comment.body, '@agent review')
    # …
        with:
          model: "claude-haiku-5"
  implement:
    if: "!startsWith(github.event.comment.body, '@agent review')"
    # …
        with:
          model: "claude-sonnet-5"
          fallback_model: "openai:gpt-5" # used if the primary fails to initialize or a call fails mid-run
```

Use [recipe 19](#19-pick-a-model-with-evals-before-rollout) to check that the cheaper model is good enough before you switch.

## 12. A self-hosted or local model

Any OpenAI-compatible endpoint works, including vLLM, LM Studio and Ollama on a self-hosted runner:

```yaml
jobs:
  agent:
    runs-on: [self-hosted, gpu]
    steps:
      # …
      - uses: dipjyotimetia/deep-agent-action@main
        with:
          model: "openai-compatible:qwen2.5-coder:32b"
          base_url: "http://localhost:11434/v1"
          max_total_tokens: "300000" # max_cost_usd cannot price a local model
        env:
          PROVIDER_API_KEY: "unused" # some servers require a non-empty key
```

Smaller local models often struggle with long tool-using loops; run the evals against your endpoint first (`bun run eval --model openai-compatible:<name> --base-url <url>`).

## 13. A locked-down setup for sensitive repositories

**Use when** the agent must not be able to reach the network, read runner secrets, or publish outside a known area.

```yaml
        with:
          # Commands and stdio MCP servers run in a container with no network.
          shell_sandbox: docker
          shell_sandbox_image: "node:22-bookworm@sha256:<digest>"
          shell_sandbox_network: none
          # Only what the project needs.
          allowed_commands: "node,npm,git,ls,cat,grep"
          # Built-in file tools may write only under src/ and test/.
          filesystem_permissions: |
            [
              { "operations": ["write"], "paths": ["/src/**", "/test/**"], "mode": "allow" },
              { "operations": ["write"], "paths": ["/**"], "mode": "deny" }
            ]
          # Never published, whatever the agent does in its checkout.
          protected_paths: |
            .github/CODEOWNERS
            infra/**
            **/*.pem
          require_push_approval: "true"
          max_cost_usd: "2.00"
          max_runtime_minutes: "15"
```

Layers, from the inside out: filesystem rules constrain the agent's file tools; the sandbox and command lists constrain its shell; `protected_paths` and the built-in floor (`.deepagents/**`, `.github/workflows/**`, repo config) are enforced by the control plane at landing, after the agent has stopped, so they hold even if the shell edits those files. See [security.md](security.md) for the full threat model.

## 14. Accept work on fork pull requests

**Use when** outside contributors open PRs and you want the agent to help on them. See [`examples/fork-support.yml`](../examples/fork-support.yml).

```yaml
        with:
          fork_allow_label: "agent-approved"
          shell_sandbox_image: "node:22-bookworm@sha256:<digest>"
```

A fork PR never runs until a write-access user applies the label. The fork head is fetched through `refs/pull/N/head`, its `.deepagents` guidance and repository `system_prompt` are ignored, and its changes always land as a proposal. Without a sandbox image, `shell_sandbox: auto` refuses these runs, because the shell would otherwise share the runner with the action's secrets.

## 15. Agent PRs that run your CI, with verified commits

PRs opened with the default `GITHUB_TOKEN` do not trigger other workflows. A GitHub App identity fixes that, and can also sign commits. See [`examples/github-app.yml`](../examples/github-app.yml).

```yaml
        with:
          verified_commits: "true" # commits show as "Verified"
        env:
          PROVIDER_API_KEY: ${{ secrets.PROVIDER_API_KEY }}
          APP_ID: ${{ secrets.AGENT_APP_ID }}
          APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
```

`verified_commits` lands through the GraphQL `createCommitOnBranch` mutation, which cannot record file modes: executable bits and symlinks are not preserved.

## 16. Teach the agent your repository

Two places, both optional:

**`.deepagents/AGENTS.md`**, always-on project guidance, plus on-demand skills under `.deepagents/skills/<name>/SKILL.md`:

```markdown
# Agent guidance

- pnpm monorepo. Run `pnpm -w test` before finishing; `pnpm -w lint --fix` for style.
- Tests live next to code as `*.test.ts`. Every bug fix gets a regression test.
- Never edit `generated/` or `*.lock` by hand.
- In reviews, check that new HTTP handlers call `requireAuth`.
```

**`.github/deep-agent.yml`**, a `system_prompt` appended to the base prompt:

```yaml
system_prompt: |
  Prefer small, reviewable PRs. If a request is ambiguous, implement the narrowest
  reasonable reading and list your assumptions in the summary.
```

Both are guidance only. Execution and security policy (model, commands, sandbox, budgets, landing) stays in the workflow, so a PR cannot loosen it. The agent cannot edit `.deepagents/` with its file tools, and changes to it are never published.

`npx create-deep-agent-action` writes a starter workflow and `AGENTS.md` for you.

## 17. Specialist subagents with MCP tools

**Use when** part of the work needs an external tool that the main agent should not hold directly. Each specialist names the MCP tools it may use:

```yaml
        with:
          shell_sandbox_image: "ghcr.io/astral-sh/uv:python3.13-bookworm-slim"
          mcp_config: |
            { "mcpServers": { "fetch": { "command": "uvx", "args": ["mcp-server-fetch"] } } }
          subagents: |
            [
              {
                "name": "docs-researcher",
                "description": "Looks up library documentation and release notes on the web.",
                "systemPrompt": "Fetch only official documentation. Return a short summary with links.",
                "mcpTools": ["fetch"]
              }
            ]
```

The main agent delegates with its `task` tool. Specialists run synchronously, inherit the main agent's filesystem floor, cannot broaden its file access, and are not available in review mode. See [`examples/mcp-tools.yml`](../examples/mcp-tools.yml) and [configuration.md](configuration.md#specialist-subagents).

## 18. Chain the result into other steps

Every run sets outputs you can act on. For example, label the PR and post a notice when the agent was stopped early:

```yaml
      - uses: dipjyotimetia/deep-agent-action@main
        id: agent
        with:
          max_cost_usd: "2.00"
        env:
          PROVIDER_API_KEY: ${{ secrets.PROVIDER_API_KEY }}

      - name: Flag partial work
        if: steps.agent.outputs.budget_stopped == 'true' || steps.agent.outputs.timed_out == 'true' || steps.agent.outputs.stalled == 'true'
        env:
          GH_TOKEN: ${{ github.token }}
          PR_URL: ${{ steps.agent.outputs.pr_url }}
        run: |
          if [ -n "$PR_URL" ]; then gh pr edit "$PR_URL" --add-label "agent: partial"; fi

      - name: Record spend
        if: always()
        env:
          COST: ${{ steps.agent.outputs.cost_usd }}
          FILES: ${{ steps.agent.outputs.files_changed_count }}
        run: echo "Agent run cost ${COST:-unknown} USD and changed ${FILES:-0} file(s)."
```

Pass outputs through `env:` rather than interpolating them into `run:`: `summary` and `result_json` contain model-written text. The full record (`result_json`) and the uploaded `deep-agent-run-<uuid>` artifact (name in `audit_artifact`) are there for dashboards and audits.

## 19. Pick a model with evals before rollout

The repository ships an [eval suite](../evals/README.md): small fixture repositories with a request and graders that check the outcome, run through the same agent assembly and prompts the action uses. Use it to compare models or to check a cheaper one before switching:

```bash
git clone https://github.com/dipjyotimetia/deep-agent-action && cd deep-agent-action
bun install
PROVIDER_API_KEY=… bun run eval --model claude-sonnet-5 --trials 3
PROVIDER_API_KEY=… bun run eval --model claude-haiku-5 --trials 3 review
```

It reports pass rate, how many cases passed every trial, tokens, cost and time, per case and per tag (`capability`, `safety`, `review`, …). To run it in Actions instead, use the manual **Evals** workflow (`.github/workflows/evals.yml`) in this repository or copy it into a fork.

To see candidates side by side, use the promptfoo config: add a `providers` entry per model to [`evals/promptfoo/promptfooconfig.yaml`](../evals/promptfoo/promptfooconfig.yaml), then run `bun run eval:promptfoo` and open `npx promptfoo@0.128.0 view`. It also adds a model-graded check that each run's final report matches what the agent actually did. Set `LANGSMITH_TRACING=true` to trace every call in LangSmith while comparing. Details: [evals/README.md](../evals/README.md#with-promptfoo).
