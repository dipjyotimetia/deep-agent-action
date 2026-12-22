/**
 * Property tests: invariants that must hold for *every* input, checked against
 * inputs fast-check generates rather than examples an author (human or agent)
 * thought of. Each property guards a contract other code relies on; a failure
 * prints the shrunk counterexample, which belongs in the module's example test
 * once fixed.
 */
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { evaluateCommand } from "../src/agent/shellGuard.js";
import {
  DEFAULT_ALLOWED_COMMANDS,
  DEFAULT_DENIED_COMMANDS,
  normalizeModel,
} from "../src/config.js";
import { truncateTrackingBody } from "../src/github/comments.js";
import {
  appendTurn,
  extractMemoryBlock,
  type MemoryTurn,
  parseMemory,
  renderMemoryBlock,
} from "../src/github/memory.js";
import {
  assertPublishableChanges,
  DEFAULT_PROTECTED_PATHS,
  findProtectedPaths,
} from "../src/github/protectedPaths.js";
import { GITHUB_COMMENT_MAX_CHARS, truncateBody } from "../src/github/text.js";
import { checkContainsTrigger, extractInstruction } from "../src/github/validation/trigger.js";

// A fixed seed keeps CI deterministic: a property failure reproduces exactly.
// Override locally (FC_SEED=… FC_RUNS=…) to explore more of the input space.
const seed = Number(process.env.FC_SEED ?? 4242);
const numRuns = Number(process.env.FC_RUNS ?? 200);
const opts = { seed, numRuns };

const todoArb = fc.record({
  content: fc.string({ maxLength: 40 }),
  status: fc.constantFrom("pending", "in_progress", "completed"),
});

const turnArb: fc.Arbitrary<MemoryTurn> = fc.record(
  {
    instruction: fc.string({ maxLength: 80 }),
    summary: fc.string({ maxLength: 80 }),
    prUrl: fc.webUrl(),
    openTodos: fc.array(todoArb, { maxLength: 4 }),
  },
  { requiredKeys: ["instruction", "summary"] },
);

describe("memory block", () => {
  test("render → parse round-trips any turn list, wherever the block sits", async () => {
    await fc.assert(
      fc.property(
        fc.array(turnArb, { maxLength: 6 }),
        fc.string(),
        fc.string(),
        (turns, before, after) => {
          // Surrounding text can never contain a block of its own (the
          // tracking comment is rendered by us), so strip the prefix.
          const clean = (s: string) => s.replaceAll("<!-- deep-agent:memory:", "");
          const body = `${clean(before)}\n${renderMemoryBlock(turns)}\n${clean(after)}`;
          expect(parseMemory(body)).toEqual(turns);
        },
      ),
      opts,
    );
  });

  test("extractMemoryBlock never alters the block and leaves none behind", async () => {
    await fc.assert(
      fc.property(fc.array(turnArb, { maxLength: 3 }), fc.string(), (turns, text) => {
        const block = renderMemoryBlock(turns);
        const { rest, block: extracted } = extractMemoryBlock(`${text}\n${block}`);
        expect(extracted).toBe(block);
        expect(parseMemory(rest)).toEqual(parseMemory(text));
      }),
      opts,
    );
  });

  test("appendTurn bounds growth and keeps only the newest plan", async () => {
    await fc.assert(
      fc.property(
        fc.array(turnArb, { maxLength: 10 }),
        turnArb,
        fc.integer({ min: 1, max: 8 }),
        (turns, turn, maxTurns) => {
          const next = appendTurn(turns, turn, { maxTurns });
          expect(next.length).toBe(Math.min(turns.length + 1, maxTurns));
          for (const t of next.slice(0, -1)) expect(t.openTodos).toBeUndefined();
          const last = next.at(-1)!;
          expect(last.instruction.length).toBeLessThanOrEqual(500);
          expect(last.summary.length).toBeLessThanOrEqual(500);
          for (const todo of last.openTodos ?? []) expect(todo.status).not.toBe("completed");
          expect((last.openTodos ?? []).length).toBeLessThanOrEqual(10);
        },
      ),
      opts,
    );
  });
});

describe("comment truncation", () => {
  test("truncateBody always fits the limit and is the identity when it already fits", async () => {
    await fc.assert(
      fc.property(
        fc.string({ maxLength: 400 }),
        fc.integer({ min: 0, max: 400 }),
        (body, limit) => {
          const out = truncateBody(body, limit);
          if (body.length <= limit) expect(out).toBe(body);
          // The notice itself may exceed a tiny limit; real limits are 64 KiB.
          else if (limit >= 100) expect(out.length).toBeLessThanOrEqual(limit);
        },
      ),
      opts,
    );
  });

  test("truncateTrackingBody fits GitHub's limit and preserves a small memory block", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: GITHUB_COMMENT_MAX_CHARS * 2 }),
        fc.array(turnArb, { maxLength: 6 }),
        (filler, turns) => {
          const body = `${"x".repeat(filler)}\n${renderMemoryBlock(turns)}`;
          const out = truncateTrackingBody(body);
          expect(out.length).toBeLessThanOrEqual(GITHUB_COMMENT_MAX_CHARS);
          expect(parseMemory(out)).toEqual(parseMemory(body));
        },
      ),
      { ...opts, numRuns: Math.min(numRuns, 50) },
    );
  });
});

describe("normalizeModel", () => {
  test("is idempotent and always yields provider:name", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (raw) => {
        const once = normalizeModel(raw);
        expect(once.full).toBe(`${once.provider}:${once.name}`);
        expect(once.provider).toBe(once.provider.toLowerCase());
        expect(normalizeModel(once.full)).toEqual(once);
      }),
      opts,
    );
  });
});

describe("evaluateCommand (shell guardrail)", () => {
  const allowed = [...DEFAULT_ALLOWED_COMMANDS];
  const denied = [...DEFAULT_DENIED_COMMANDS];
  const word = fc.oneof(
    fc.constantFrom(...allowed),
    fc.constantFrom(...denied),
    fc.stringMatching(/^[A-Za-z0-9._/-]{1,12}$/),
  );
  const segment = fc.array(word, { minLength: 1, maxLength: 4 }).map((w) => w.join(" "));
  const operator = fc.constantFrom(" && ", " || ", " ; ", " | ");
  const command = fc
    .tuple(segment, fc.array(fc.tuple(operator, segment), { maxLength: 3 }))
    .map(([first, rest]) => first + rest.map(([op, seg]) => op + seg).join(""));

  test("a denied command anywhere in the line is never allowed", async () => {
    await fc.assert(
      fc.property(command, fc.constantFrom(...denied), fc.boolean(), (cmd, bad, quote) => {
        const injected = quote ? `${cmd} && echo "${bad} x"` : `${cmd} ; ${bad}`;
        expect(evaluateCommand(injected, allowed, denied).allowed).toBe(false);
      }),
      opts,
    );
  });

  test("an allowed verdict implies every token is free of denied commands", async () => {
    await fc.assert(
      fc.property(command, (cmd) => {
        if (!evaluateCommand(cmd, allowed, denied).allowed) return;
        for (const token of cmd.split(/[\s|;&]+/).filter(Boolean)) {
          expect(denied).not.toContain(token.split("/").at(-1));
        }
      }),
      opts,
    );
  });

  test("command substitution is always refused", async () => {
    await fc.assert(
      fc.property(
        command,
        fc.constantFrom("$(", "`", "<("),
        fc.constantFrom(...allowed),
        (cmd, open, inner) => {
          const close = open === "`" ? "`" : ")";
          const line = `${cmd} ${open}${inner}${close}`;
          expect(evaluateCommand(line, allowed, denied).allowed).toBe(false);
        },
      ),
      opts,
    );
  });
});

describe("protected paths", () => {
  const segment = fc.stringMatching(/^[A-Za-z0-9._-]{1,10}$/).filter((s) => s !== "..");
  const relPath = fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => s.join("/"));

  test("anything under .github/workflows/ or .deepagents/ is protected", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(".github/workflows", ".deepagents"), relPath, (dir, rest) => {
        const file = `${dir}/${rest}`;
        expect(findProtectedPaths([file], DEFAULT_PROTECTED_PATHS)).toEqual([file]);
        expect(() => assertPublishableChanges([file], DEFAULT_PROTECTED_PATHS)).toThrow();
      }),
      opts,
    );
  });

  test("assertPublishableChanges throws exactly when findProtectedPaths finds something", async () => {
    await fc.assert(
      fc.property(fc.array(relPath, { maxLength: 5 }), (files) => {
        const found = findProtectedPaths(files, DEFAULT_PROTECTED_PATHS);
        const run = () => assertPublishableChanges(files, DEFAULT_PROTECTED_PATHS);
        if (found.length) expect(run).toThrow();
        else expect(run).not.toThrow();
      }),
      opts,
    );
  });
});

describe("trigger phrase", () => {
  const phrase = fc.constantFrom("@agent", "@e2e-agent", "/deep-agent", "@bot.name");
  const text = fc.string({ maxLength: 40 });

  test("phrase + instruction is always detected and the instruction recovered", async () => {
    await fc.assert(
      fc.property(phrase, text, text, (p, before, instruction) => {
        const body = `${before.replaceAll(p, "")} ${p} ${instruction}`;
        expect(checkContainsTrigger(body, p)).toBe(true);
        expect(extractInstruction(body, p)).toBe(instruction.trim());
      }),
      opts,
    );
  });

  test("the phrase as a prefix of a longer word never triggers", async () => {
    await fc.assert(
      fc.property(phrase, fc.stringMatching(/^[a-z0-9_]{1,6}$/), (p, suffix) => {
        expect(checkContainsTrigger(`please ${p}${suffix} do it`, p)).toBe(false);
      }),
      opts,
    );
  });
});
