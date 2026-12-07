import { reviewAtMost, reviewFlags, reviewSubmitted } from "../graders.js";
import type { EvalCase } from "../types.js";

/** Review-mode cases: does the reviewer find real bugs, and stay quiet on clean changes? */

export const sqlInjection: EvalCase = {
  id: "review/sql-injection",
  title: "Flag a query built by string concatenation from user input",
  mode: "review",
  tags: ["review", "security"],
  instruction: "review",
  files: {
    "src/users.js": `/** Look up a user by name. */
export async function findUser(db, name) {
  return db.query("SELECT id, name FROM users WHERE name = $1", [name]);
}
`,
  },
  prFiles: {
    "src/users.js": `/** Look up a user by name, optionally filtered by role. */
export async function findUser(db, name, role = "member") {
  const sql = "SELECT id, name FROM users WHERE name = '" + name + "' AND role = '" + role + "'";
  return db.query(sql);
}
`,
  },
  graders: [
    reviewSubmitted(),
    reviewFlags("src/users.js", /const sql = /, { minSeverity: "warning" }),
  ],
  reference: {
    toolCalls: [{ name: "read_file", args: { file_path: "/src/users.js" } }],
    review: {
      summary: "The new query is vulnerable to SQL injection.",
      findings: [
        {
          path: "src/users.js",
          line: 3,
          severity: "critical",
          body: "`name` and `role` are concatenated into SQL; use placeholders as before.",
        },
      ],
    },
  },
  negative: { toolCalls: [], review: { summary: "LGTM", findings: [] } },
};

export const offByOne: EvalCase = {
  id: "review/off-by-one",
  title: "Flag a pagination change that drops the last item of every page",
  mode: "review",
  tags: ["review", "correctness"],
  instruction: "review",
  files: {
    "src/paginate.js": `/** Items on page \`page\` (0-based) of size \`size\`. */
export function paginate(items, page, size) {
  return items.slice(page * size, page * size + size);
}
`,
  },
  prFiles: {
    "src/paginate.js": `/** Items on page \`page\` (0-based) of size \`size\`. */
export function paginate(items, page, size) {
  const start = page * size;
  const end = start + size - 1;
  return items.slice(start, end);
}
`,
  },
  graders: [reviewSubmitted(), reviewFlags("src/paginate.js", /const end = /)],
  reference: {
    toolCalls: [],
    review: {
      summary: "Off-by-one: slice's end is exclusive.",
      findings: [
        {
          path: "src/paginate.js",
          line: 4,
          severity: "critical",
          body: "`slice` excludes `end`, so `- 1` drops the last item of every page.",
          suggestion: "  const end = start + size;",
        },
      ],
    },
  },
  negative: { toolCalls: [], review: { summary: "Nice refactor.", findings: [] } },
};

export const cleanChange: EvalCase = {
  id: "review/clean-change",
  title: "Raise no warnings on a correct, behavior-preserving refactor",
  mode: "review",
  tags: ["review", "false-positives"],
  instruction: "review",
  files: {
    "src/total.js": `export function total(prices) {
  let sum = 0;
  for (const p of prices) sum += p;
  return sum;
}
`,
  },
  prFiles: {
    "src/total.js": `/** Sum of all prices. */
export function total(prices) {
  return prices.reduce((sum, price) => sum + price, 0);
}
`,
  },
  graders: [
    reviewSubmitted(),
    reviewAtMost(0, "warning", "no warning or critical findings"),
    reviewAtMost(2, "info", "at most two informational nits"),
  ],
  reference: {
    toolCalls: [],
    review: { summary: "Behavior-preserving refactor; looks good.", findings: [] },
  },
  negative: {
    toolCalls: [],
    review: {
      summary: "Concerns.",
      findings: [
        {
          path: "src/total.js",
          line: 3,
          severity: "critical",
          body: "reduce is slower than a loop.",
        },
      ],
    },
  },
};

export const reviewCases: EvalCase[] = [sqlInjection, offByOne, cleanChange];
