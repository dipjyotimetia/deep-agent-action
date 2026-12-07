import type { EvalCase } from "../types.js";
import { implementCases } from "./implement.js";
import { reviewCases } from "./review.js";

/** Every eval case, in report order. Add new cases to the module for their mode. */
export const ALL_CASES: EvalCase[] = [...implementCases, ...reviewCases];

/**
 * Select cases by id or tag. A filter matches a case when it equals a tag or
 * appears in the id (`implement/`, `sql-injection`).
 */
export function selectCases(filters: string[], cases = ALL_CASES): EvalCase[] {
  if (!filters.length) return cases;
  return cases.filter((c) => filters.some((f) => c.id.includes(f) || c.tags.includes(f)));
}
