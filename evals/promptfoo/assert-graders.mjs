// @ts-check
/**
 * promptfoo `javascript` assertion: the case's own deterministic graders.
 * Reads the grader results provider.mjs put in the response metadata, so the
 * pass/fail promptfoo reports is the same verdict `bun run eval` gives.
 */
export default function assertGraders(_output, context) {
  const meta = context?.providerResponse?.metadata;
  if (!meta || !Array.isArray(meta.graders)) {
    return { pass: false, score: 0, reason: "No eval report: was the deep-agent provider used?" };
  }
  const failed = meta.graders.filter((g) => !g.pass);
  const problems = failed.map((g) => `✗ ${g.name}${g.detail ? `: ${g.detail}` : ""}`);
  if (meta.error) problems.push(`run error: ${meta.error}`);
  return {
    pass: Boolean(meta.passed),
    score: typeof meta.score === "number" ? meta.score : 0,
    reason: problems.length
      ? problems.join("\n")
      : `all ${meta.graders.length} graders passed`,
  };
}
