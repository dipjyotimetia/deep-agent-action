# Feature review

A point-in-time audit of the action's feature surface against best practices for agentic GitHub Actions (benchmarked against mature actions such as `anthropics/claude-code-action`). It records what the action does well, the gaps that review closed, and the larger items deliberately deferred to a roadmap rather than half-built.

## Strengths

- **Control-plane security model.** Gating (fork protection, human check, permission check) runs before the agent; landing (commit/branch/push/PR) runs after it, and treats the checkout as tampered. See [security.md](security.md).
- **Container isolation.** Setting `shell_sandbox_image` gives shell commands and stdio MCP servers no access to the action's secrets, and shell commands no network and a read-only `.git`. Without an image, runs driven by outside input are refused, and `src/agent/env.ts` keeps secrets out of the shell's environment but not out of reach of allow-listed interpreters.
- **Unweakenable command deny-list.** Execution policy is workflow-owned, and the built-in deny-list is always merged (`src/config.ts`). `.github/deep-agent.yml` supports only `system_prompt`.
- **Budget metering that counts subagents.** The `BudgetMeter` is a LangChain callback (not a stream-loop check), so subagent token spend is metered too, and a breach aborts mid-subagent. Budget/runtime stops land partial work through the approval path instead of losing it.
- **Sticky tracking comment with live plan + cross-run memory.** One comment per thread, updated in place, carrying a hidden, base64-encoded turn history that is fed back fenced as _data, not instructions_ (prompt-injection guard, `src/github/memory.ts`).
- **Deepagents-native project policy.** Repository `.deepagents/AGENTS.md` memory and progressive-disclosure skills are wired through the backend, with strict profile/permission validation and an always-on write-protection floor for `.deepagents/`.
- **Current Deepagents core harness.** The action runs `deepagents` 1.16 with todo planning (opt-in upstream since 1.12), filesystem read/write/edit/delete tools, automatic context management, and synchronous task delegation. It exposes model harness profiles, filesystem policy, repository skills, and specialist subagents without replacing the action-owned security boundary. `test/agentContract.test.ts` runs against the real graph, so upstream changes to any of this fail CI.
- **Honest lifecycle.** Unsupported ephemeral-runner HITL controls were removed; MCP is explicitly workflow-owned and approval-gated landing protects repository changes.
- **Safe repository bootstrap.** `npx create-deep-agent-action` creates a pinned, least-privilege workflow and optional read-only guidance without handling provider secrets or GitHub administration.
- **Typed activity visibility.** Tool calls and results from main and subagent streams are deduplicated into the tracking comment and audit record.
- **Static provider imports + smoke check.** All 8 providers are constructed via static imports; CI's smoke step constructs each of them, catching the provider-package-loading class of bug that unit tests cannot.
- **Auditability.** Every run emits `result_json`, a job summary, and a retained `deep-agent-run.json` artifact recording the plan, every tool call (including blocked ones and why), files changed, tokens, and cost.
- **Honest docs.** Documented inputs map to real execution behavior; inert bridge-mode inputs are not exposed.

## Recent versatility additions

- **Ready-made `task` presets** (`fix-ci`, `changelog`, `docs`, `maintenance`, `security-audit`) with default instructions and system-prompt suffixes.
- **`workflow_run` CI auto-fix** that downloads failed job logs, refuses fork heads, and always approval-gates landing.
- **Discrete structured outputs** (`mode`, `task`, `summary`, `files_changed*`, token/cost fields, `findings_json`) for downstream workflow steps.
- **`fallback_model`** for primary model construction failures.

## Gaps closed by this review

| Gap                                                                                                                                 | Fix                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No retry on GitHub API calls — a transient 5xx or secondary rate limit failed the run                                               | Retry hook on every Octokit instance (`src/github/client.ts`): exponential backoff, rate limits retried for all methods, 5xx retried for GET/HEAD only (a retried mutation could double-post) |
| Comment bodies could exceed GitHub's 65,536-char limit and fail the API call                                                        | `truncateBody` (`src/github/text.ts`) clamps at the API boundary, preserving the tracking marker and the memory block                                                                         |
| No run-level wall-clock cap — only GitHub's job `timeout-minutes`, which kills the job and loses all work                           | `max_runtime_minutes` input: aborts the agent gracefully via the shared `AbortController` and lands partial work as a draft, with a `timed_out` output                                        |
| LangGraph recursion limit hardcoded at 150                                                                                          | `recursion_limit` input                                                                                                                                                                       |
| Review findings were plain text                                                                                                     | Optional `severity` (`critical`/`warning`/`info`) and `suggestion` fields — rendered as a bold prefix and a one-click GitHub suggested change (`src/github/review.ts`)                        |
| Review mode could reach repository edit/shell tools and wrote its handoff into the checkout                                         | Mode-specific filesystem tools, isolated temporary review output, and changed-file/containment/symlink checks before auto-applying suggestions                                                |
| Delegated subagents could bypass main-agent shell middleware                                                                        | Command policy moved to the shared local-shell backend, with delegated-subagent regression coverage                                                                                           |
| Simultaneous mentions raced the sticky comment/memory (last write wins) and could push non-fast-forward                             | `concurrency` group documented in the README quickstart, every example workflow, and [troubleshooting.md](troubleshooting.md)                                                                 |
| System prompt claimed "network access is unavailable" (only specific commands are denied)                                           | Reworded to the accurate claim: no credentials + denied fetch commands                                                                                                                        |
| Permission-lookup failures were swallowed silently; push failures surfaced raw git errors (and could echo the tokenized remote URL) | Failure reason logged as a warning; push errors pass stderr through `explainGitHubError` (protected-branch and non-fast-forward hints) with the access token redacted                         |
| Deepagents had first-class memory/skills/policy features available but the action did not expose them                               | Repository-local memory and skills, strict policy inputs, protected filesystem rules, explicit MCP tool selection, and typed activity                                                         |

## Roadmap (deliberately deferred)

These are real gaps versus the strongest agentic actions, each big enough to deserve its own design rather than a bolt-on:

- **Hosted bridge mode.** Not exposed until it has an implemented, tested runtime contract.
- **Async remote subagents.** Deepagents can coordinate non-blocking remote Agent Protocol workers, but that requires a durable service endpoint, its own authentication, lifecycle, and cost controls. A single ephemeral Actions job cannot safely provide those guarantees.
- **Persistent checkpointers and stores.** Long-lived LangGraph state, durable tool interrupts, and writable cross-run memory need a scoped backing service and conflict/security policy. This action intentionally uses bounded sticky-comment continuity plus read-only repository guidance instead.
- **Cost-table coverage.** `src/agent/cost.ts` prices the major Anthropic/OpenAI/Gemini families; Bedrock/Vertex model ids and newer models fall back to token-only reporting (pair `max_cost_usd` with `max_total_tokens` meanwhile).
- **A default sandbox image.** The image must supply each repository's toolchain, so there is no built-in one, and trusted runs without an image still use the runner, with a warning.
- **Budget fail-open on silent providers.** A provider reporting neither `usage_metadata` nor `llmOutput.tokenUsage` contributes zero to the meter, so token caps can't bind for it. `max_runtime_minutes` now provides a provider-independent backstop.
- **Cancellation handling.** A cancelled workflow job currently strands the tracking comment on "Working on it…"; a small cleanup path (or a `cancel-in-progress` note) would close the loop.
