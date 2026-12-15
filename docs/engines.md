# Agent engines

The action is split in two. The **control plane** gates the event, prepares the
checkout and shell, mirrors progress, and lands the result. The **engine** is the
agent harness that drives the model in between. The control plane owns the
security boundary, so it stays the same whichever engine runs.

Today there is one engine, `deepagents` (LangChain Deep Agents), and it is the
default. The `engine` input and the `AgentEngine` contract exist so that another
harness, such as the Claude Agent SDK or the OpenAI Agents SDK, can be added
without touching gating or landing.

```yaml
- uses: dipjyotimetia/deep-agent-action@v1
  with:
    engine: deepagents   # the default; an unknown id fails the run
```

## Who owns what

| Concern                                                       | Owner         | Where                                     |
| ------------------------------------------------------------- | ------------- | ----------------------------------------- |
| Trigger, permission, fork and actor gating                    | Control plane | `src/index.ts`, `src/github/validation/`  |
| Checkout, Git trust snapshot, branch continuity               | Control plane | `src/flows/`, `src/github/ops.ts`         |
| Shell runner and Docker sandbox, `terminateAll` before landing | Control plane | `src/flows/shared.ts`, `src/agent/shellExec.ts` |
| System prompt and user message (untrusted text fenced)        | Control plane | `src/agent/prompt.ts`                     |
| Tracking comment, memory, `@agent resume`                     | Control plane | `src/github/comments.ts`, `memory.ts`     |
| Review validation and posting                                 | Control plane | `src/flows/review.ts`, `src/github/review.ts` |
| Protected paths, commit, push, PR                             | Control plane | `src/github/`                             |
| Model construction and `fallback_model`                       | Engine        | `src/engine/deepagents.ts`                |
| Tools, MCP servers, subagents, context management             | Engine        | `src/engine/deepagents.ts`, `src/agent/`  |
| The agent loop, and enforcing the run's ceilings              | Engine        | `src/agent/stream.ts`                     |

Issue triage is a single structured model call, not an agent run, so it stays
outside the engine and builds its own model (`src/modes/triage.ts`).

## The contract

`src/engine/types.ts` defines it. In short:

```ts
interface AgentEngine {
  readonly id: EngineId;
  readonly modelSpec: string; // the model in use, after any fallback
  implement(task: ImplementTask, options: EngineRunOptions): Promise<EngineRunResult>;
  review(task: ReviewTask, options: EngineRunOptions): Promise<EngineRunResult>;
  close(): Promise<void>;
}
```

- **Tasks** carry rendered prompts, the checkout path, the tool-call audit sink,
  whether repository guidance is trusted, a directory for harness artifacts, and
  for implement runs the `ShellRunner` and an optional `resumePlan`.
- **Run options** carry the ceilings (budget, runtime, step limit, repeated-call
  limit) and the progress hooks the tracking comment uses.
- **Results** carry the plan, closing summary, token usage, cost, activity, the
  stop reason for a deliberate early stop, and for reviews the unvalidated
  structured response.
- **Setup** is an `EngineFactory` registered in `src/engine/index.ts`. It builds
  the model and starts any tools. Whatever it starts, `close()` stops.

## Invariants every engine must keep

These follow from [security.md](security.md). An engine that cannot keep one is
not registered.

1. **Every command goes through `task.shellRunner`.** That is what enforces the
   allow/deny list, the Docker sandbox, and `terminateAll` before landing. A
   harness with its own shell tool (Claude Code's `Bash`, Codex's exec) must have
   it disabled and replaced with a tool that calls the runner, or have every call
   intercepted and routed there.
2. **The engine never lands anything.** No commit, push, or PR, and no Git
   credentials. The control plane lands after the engine returns.
3. **File tools stay inside `rootDir`.** `.git` stays unreachable and `.deepagents`
   read-only. Anything the harness writes for itself (evicted results, transcripts,
   session files) goes to `task.artifactDir`, never the checkout, or `git add -A`
   publishes it.
4. **Secrets stay out of subprocesses.** Any process the engine starts gets the
   `buildShellEnv()` allow-list, not `process.env`. The provider key is passed to
   the client in-process.
5. **Ceilings are honored, and an early stop is a result.** Budget, runtime, step
   and repeated-call limits stop the run and set `stopped`. They don't throw.
   A provider or infrastructure failure does throw, so partial work is proposed
   for review.
6. **Review is read-only.** No write tools and no shell. The structured response
   must match `ReviewResponseSchema`. If there is none, leave it `undefined`: the
   flow then fails visibly instead of posting an empty review.
7. **Untrusted guidance is ignored.** With `trustRepoGuidance: false` (a fork
   head), no repository file may shape the agent. For a harness that loads its
   own project files (`CLAUDE.md`, `.claude/settings.json`, `AGENTS.md`), that
   loading must be off for fork heads, and its settings files must never be
   allowed to widen permissions.
8. **Static imports only.** Engines and their provider clients are imported
   statically, like provider models (REVIEW.md R1), and `bun run smoke` must
   construct them.
9. **Nothing is resumed.** The runner is ephemeral. `@agent resume` arrives as
   `resumePlan`; an engine must not rely on its own session store.

## Adding an engine

1. Add the id to `ENGINE_IDS` in `src/engine/types.ts`. The registry in
   `src/engine/index.ts` then fails to compile until a factory is added.
2. Write `src/engine/<id>.ts` with a factory that builds the model, starts tools,
   and returns an `AgentEngine`.
3. Reuse `test/engine.test.ts`'s behavioral checks against the new engine with a
   scripted or recorded model: prompts reach the model, the shell goes through the
   runner, the plan and resume plan come back, and review is read-only and returns
   the structured response. Add tests for each invariant above that the harness
   could break.
4. Refuse engine-specific inputs that belong to another engine. For example,
   `harness_profile`, `filesystem_permissions` and `subagents` are deepagents-only.
   If one is set with another engine, fail the run rather than ignore it.
5. Validate providers. Fail at setup if the engine can't serve the configured
   model (for example, the Claude Agent SDK serves Anthropic, Bedrock and Vertex).
6. Add the engine to `bun run smoke`, document it here and in the `engine` input,
   and run the live E2E workflow against it.

## Candidate engines

These are notes for future work, not commitments.

- **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`). It is a strong harness
  for Claude models, with built-in MCP, hooks and permission callbacks. It runs the
  Claude Code runtime as a subprocess, so invariant 4 needs an explicit `env`.
  Invariant 1 needs the built-in `Bash` tool disallowed and an in-process
  `execute` tool backed by `shellRunner`. Invariant 7 needs project setting
  sources turned off for fork heads. Check the current SDK docs for the option
  names.
- **OpenAI Agents SDK** (`@openai/agents`). It runs in-process with function tools,
  so routing the shell through the runner is straightforward. Its sandbox agents
  are still in beta, and invariant 1 rules them out anyway.
- **Codex CLI**. It brings its own sandbox and exec tool. Routing every command
  through the runner may not be possible. If it isn't, Codex can only be offered
  where the whole engine process runs inside the Docker sandbox, which needs a
  separate design.

## Known gaps

- Budget metering (`BudgetMeter`) is a LangChain callback inside the deepagents
  engine. Another engine has to meter usage itself, and can share the price table
  in `src/agent/cost.ts`.
- Every provider SDK is still installed on every run. Optional per-engine and
  per-provider dependencies would cut install time once there is more than one
  engine.
