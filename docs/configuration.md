# Configuration

Everything you can tune, in one place. There are three configuration surfaces:

1. [**Action inputs**](#action-inputs) — set in your workflow `with:` block.
2. [**Environment variables**](#environment-variables) — secrets and provider credentials, set in `env:`.
3. [**Per-repo config file**](#per-repo-config-file) — `.github/deep-agent.yml`, committed to the repository.

For a safe starter workflow, run `npx create-deep-agent-action` from the target Git repository. It writes the workflow and optional `.deepagents/AGENTS.md` guidance, but deliberately leaves provider secrets and GitHub repository settings to maintainers.

---

## Action inputs

All inputs are optional. Source of truth: [`action.yml`](../action.yml).

### Triggering

| Input                          | Default  | Notes                                                                                                                                                                                                                     |
| ------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trigger_phrase`               | `@agent` | Matched at a word boundary, case-insensitive — `@agentic` does not match `@agent`.                                                                                                                                        |
| `prompt`                       | —        | An explicit instruction that bypasses the trigger phrase. Used for `workflow_dispatch`, `schedule`, and `workflow_run`; see the task presets below.                                                                        |
| `task`                         | —        | Ready-made preset: `fix-ci`, `changelog`, `docs`, `maintenance`, `security-audit`. Provides a default instruction and system-prompt suffix. An explicit `prompt` overrides the instruction text. See [`examples/`](../examples/). |
| `auto_review_on`               | —        | Comma/newline-separated `pull_request` actions that auto-trigger review without a mention (e.g. `opened,synchronize,ready_for_review`). Empty keeps mention-only behavior. See [`examples/review.yml`](../examples/review.yml). |
| `auto_run_label`               | —        | Label that, when applied to an issue, runs the agent without a trigger-phrase match. The issue's title/body (or `auto_run_default_instruction`) becomes the instruction.                                                  |
| `auto_run_assignee`            | —        | GitHub username that, when assigned to an issue, runs the agent without a trigger-phrase match.                                                                                                                           |
| `auto_run_default_instruction` | —        | Fallback instruction for an `auto_run_label`/`auto_run_assignee` event when the issue has no usable title/body text.                                                                                                      |

### Model

| Input            | Default           | Notes                                                                                                      |
| ---------------- | ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `model`          | `claude-sonnet-5` | Optionally provider-prefixed (`openai:gpt-5`). See [providers.md](providers.md).                           |
| `fallback_model` | —                 | Optional provider-prefixed model used when the primary fails to initialize, and to retry a model call that fails mid-run (implement mode).                          |
| `base_url`       | —                 | Required for the `openai-compatible` provider; ignored otherwise.                                          |

### Authorization

| Input                     | Default       | Notes                                                                                                            |
| ------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------- |
| `allowed_permissions`     | `write,admin` | Comma-separated repo permission levels allowed to trigger the agent. `maintain` satisfies a `write` requirement. |
| `fork_allow_label`        | —             | A label a write-access user applies to a fork PR to authorize a run. If unset, fork PRs **never** run.           |
| `allow_automation_actors` | `false`       | Allow bot actors on schedule/dispatch automation. Same-repo `workflow_run` CI-fix already allows bots and forces approval-gated landing; fork `workflow_run` heads are always refused. |

### Landing changes

| Input                   | Default | Notes                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `require_push_approval` | `true`  | Gate landing behind human review: draft PR (issue mode) or a proposed branch + compare link (PR mode). Set `false` only when direct landing is intentional.                                                                                                                                                                                                                                             |
| `verified_commits`      | `false` | Land via the GitHub App's `createCommitOnBranch` GraphQL mutation instead of `git push`, so commits show as "Verified". **Requires** `app_id`/`app_private_key` — the run fails loudly if set without App auth (no silent fallback to unsigned commits). **Limitation:** the mutation has no file-mode field, so executable-bit/symlink changes are not preserved (files always land as mode `100644`). |
| `protected_paths`       | —       | Comma/newline-separated repository-relative globs that must never be published. This extends the immutable floor protecting `.deepagents/**`, recognized deep-agent config paths, and `.github/workflows/**`.                                                                                                                                                                                                                    |

### Triage (opt-in)

| Input                   | Default | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enable_triage`         | `false` | On a new issue with no trigger phrase, run a cheap one-shot structured-output classification deciding: open a PR, request a review (only if the issue is actually a PR), ask for clarification, add labels, or do nothing. Only ever acts when the issue's author passes the same human + `allowed_permissions` check as a manual mention — triage never lowers the authorization bar. Skipped entirely if a tracking comment already exists on the issue (so it only ever runs once), and skipped whenever an explicit trigger (phrase, `auto_run_label`/`auto_run_assignee`) already matched. Any resulting `open_pr`/`review` run is forced through the approval gate (draft PR / proposed branch) regardless of `require_push_approval`. |
| `triage_allowed_labels` | —       | Labels the triage classifier may apply via the `label` action. Anything it proposes outside this list is dropped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `triage_model`          | `model` | Model used for the one-shot classification call — set a cheaper model here to avoid running the full configured model on every untriggered issue.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### Shell guardrails

| Input                   | Default               | Notes                                                                         |
| ----------------------- | --------------------- | ----------------------------------------------------------------------------- |
| `allowed_commands`      | dev toolchain (below) | Comma/newline-separated allow-list. Setting it **replaces** the default list. |
| `denied_commands`       | —                     | Extra names to block. Always **merged with** the built-in deny-list.          |
| `shell_timeout_seconds` | `600`                 | Max seconds per shell command.                                                |
| `shell_sandbox`         | `auto`                | `auto` uses Docker when an image is set. With no image it refuses runs driven by outside input and warns on the rest. `docker` requires the image; `none` explicitly accepts running on the runner. See [security.md](security.md#choosing-where-commands-run). |
| `shell_sandbox_image`   | —                     | Image with your toolchain for sandboxed shell commands and stdio MCP servers, pinned by digest. Setting this turns the sandbox on. |
| `shell_sandbox_network` | `none`                | Container network: `none` or `bridge` (needed if commands install dependencies). |
| `mcp_sandbox_network`   | `bridge`              | Container network for sandboxed stdio MCP servers: `bridge` or `none`.           |

**Default allow-list** (from [`src/config.ts`](../src/config.ts)):

```
git, ls, cat, mkdir, touch, cp, mv, node, npm, npx, pnpm, yarn, bun,
python, python3, pip, pytest, go, make, cargo, rustc,
sed, grep, find, echo
```

**Always-on deny-list** (cannot be removed, even via repo config):

```
curl, wget, nc, ncat, ssh, scp, sudo, su, telnet, dd, mkfs, shutdown, reboot
```

The deny-list always wins: a command on both lists is blocked. See [security.md](security.md) for how commands are parsed.

### Identity & landing

| Input                        | Default               | Notes                                                                                                                                                |
| ---------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github_token`               | `${{ github.token }}` | Token for GitHub API/git. PRs opened with the default token don't trigger downstream CI.                                                             |
| `app_id` / `app_private_key` | —                     | A GitHub App identity (mints a scoped, short-lived token). Use when you need the agent's PRs to run CI. Also read from `APP_ID` / `APP_PRIVATE_KEY`. |
| `require_push_approval`      | `true`                | When `true`, changes land as a draft PR (issue mode) or a proposed branch + compare link (PR mode) instead of landing directly.                      |
| `protected_paths`            | —                     | Additional repository-relative paths the agent may never publish.                                                                                    |

> **Letting `GITHUB_TOKEN` open PRs.** With the default token you must enable **Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests"**, or the run fails with _"GitHub Actions is not permitted to create or approve pull requests"_. A GitHub App identity avoids this. See [troubleshooting](troubleshooting.md#github-actions-is-not-permitted-to-create-or-approve-pull-requests).

### Cost & runtime controls

Cost is estimated from a built-in price table (`src/agent/cost.ts`, dated in `PRICES_AS_OF`). Prompt-cache reads and writes, which the harness turns on for Anthropic and Bedrock, are priced at their discounted or premium rates rather than as full-price input.

All are unset by default (no cap). A cap is metered across **every** model call — the main agent and its subagents — and aborts the run the instant a ceiling is crossed; the partial work then lands through the approval path (a draft PR / proposed branch) for review, and the matching output (`budget_stopped` or `timed_out`) is set to `true`. A no-progress loop or recursion ceiling sets `stalled` instead.

| Input                 | Default | Notes                                                                                                                                                                                                                                                                                     |
| --------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `max_cost_usd`        | —       | Abort once estimated spend reaches this many USD. **Requires a known model price** (see [`src/agent/cost.ts`](../src/agent/cost.ts)); on an unpriced model it never fires, so pair it with `max_total_tokens`.                                                                            |
| `max_total_tokens`    | —       | Abort once cumulative billed tokens (input + output) reach this many. The count is **re-evaluated on each model call as the context grows**, not a running sum of fresh tokens — set it generously.                                                                                       |
| `max_runtime_minutes` | —       | Abort the agent once it has been running this many minutes. Unlike GitHub's job-level `timeout-minutes` — which kills the job and loses everything — this stops the agent gracefully and lands the partial work as a draft for review. Use both: this cap somewhat below the job timeout. A cancelled run (or a job that hits `timeout-minutes`) stops the agent and proposes finished edits too, but the runner allows only a few seconds before killing the process, so don't rely on it for large landings. |

A malformed value (e.g. `"$5"` or a negative number) fails the run loudly rather than silently disabling the cap — a budget control has no safe default.

### Tools & UX

| Input                     | Default | Notes                                                                                                                                                                           |
| ------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp_config`              | —       | MCP servers JSON (see [mcp-tools.yml](../examples/mcp-tools.yml)).                                                                                                              |
| `mcp_optional`            | `false` | `true` skips MCP servers that fail to load (invalid JSON, a server that can't connect) with a warning. By default the run fails before any model call. |
| `harness_profile`         | —       | Strict JSON deepagents harness profile. Supports prompt suffixes, tool-description overrides, excluded tools/middleware, and general-purpose subagent settings.                 |
| `filesystem_permissions`  | —       | Strict JSON array of deepagents filesystem rules. Paths must be absolute globs; built-in filesystem writes under `.deepagents/` are always denied.                              |
| `subagents`               | —       | Strict JSON array of synchronous specialist declarations. Every specialist must explicitly list the MCP tools it may use. See [Specialist subagents](#specialist-subagents).    |
| `comment_debounce_ms`     | `8000`  | Minimum interval between edits to the sticky progress comment.                                                                                                                  |
| `recursion_limit`         | `150`   | Max agent super-steps per run. A long read → edit → test → fix loop can reach the ceiling; raise it only when the work is making progress.                                      |
| `max_repeated_tool_calls` | `8`     | Stops an agent after this many identical tool calls without a main-agent todo update. Arguments are compared in memory only and are never added to the public tracking comment. |

### Deepagents memory and skills

The action automatically discovers only these repository-local sources:

```text
.deepagents/AGENTS.md
.deepagents/skills/<skill-name>/SKILL.md
```

`AGENTS.md` is loaded as always-on project guidance. Skills are loaded progressively: the agent receives their metadata first and reads a full `SKILL.md` only when the task needs it. These `.deepagents` paths are the only repository guidance sources loaded by the harness. Built-in Deep Agents filesystem permissions do not constrain shell execution; the action therefore prevents protected paths from being published after either landing path, while command policy remains a separate guardrail rather than a process sandbox.

The action's existing sticky-comment memory remains the durable per-issue/PR conversation history. It is separate from repository guidance. MCP servers are workflow-owner configuration and may have their own side effects; use only deliberately scoped servers and rely on approval-gated landing for repository changes.

### Specialist subagents

`subagents` opts into named **synchronous** specialists for focused implement-mode work. Each item requires `name`, `description`, `systemPrompt` (or YAML `system_prompt`), and a non-empty `mcpTools` allow-list. It may select a statically configured provider model, paths below `/.deepagents/skills/`, deny-only filesystem rules, and a `findings` structured response.

The built-in `general-purpose` subagent cannot be replaced. Referenced MCP tools must exist, and a specialist cannot broaden the main agent's filesystem access. Specialists are not enabled in review mode.

---

## Environment variables

Set these under `env:` (usually from `secrets`). Provider keys can come from a generic `PROVIDER_API_KEY` or a provider-specific variable.

| Variable                                                                         | Used for                                                                             |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `PROVIDER_API_KEY`                                                               | Generic provider key (Anthropic / OpenAI / Google / OpenRouter / OpenAI-compatible). |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GOOGLE_API_KEY` / `OPENROUTER_API_KEY` | Provider-specific fallbacks for the key.                                             |
| `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_*`                                         | Azure OpenAI deployment/instance/version.                                            |
| `AWS_REGION` / `AWS_DEFAULT_REGION`, AWS credential chain                        | AWS Bedrock.                                                                         |
| `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_LOCATION` / `CLOUD_ML_REGION`    | GCP Vertex AI.                                                                       |
| `APP_ID` / `APP_PRIVATE_KEY`                                                     | GitHub App identity (alternative to the inputs).                                     |

Resolution order for the provider key: `provider_api_key` input → `PROVIDER_API_KEY` → `ANTHROPIC_API_KEY` → `OPENAI_API_KEY` → `GOOGLE_API_KEY` → `OPENROUTER_API_KEY`. See [providers.md](providers.md) for per-provider detail.

> These are never placed in the agent **shell's** environment. For isolation beyond that, set `shell_sandbox_image` — see [security.md](security.md#3-shell-environment).

---

## Per-repo config file

Commit an optional guidance file to add repository-specific instructions without giving repository content authority over execution or security policy. The action reads the first that exists:

```
.github/deep-agent.yml
.github/deep-agent.yaml
.deep-agent.yml
```

### Fields

Source of truth: [`src/config/repoConfig.ts`](../src/config/repoConfig.ts).

| Field           | Type   | Effect                                                         |
| --------------- | ------ | -------------------------------------------------------------- |
| `system_prompt` | string | Extra instructions appended to the agent's base system prompt. |

### Example

```yaml
# .github/deep-agent.yml
system_prompt: |
  This is a TypeScript monorepo managed with pnpm. Always co-locate tests with
  the code they cover, and never edit files under generated/.
```

Unknown fields are ignored. Put model choice, shell policy, budgets, MCP configuration, filesystem permissions, subagents, and landing policy in the workflow that invokes the action.
