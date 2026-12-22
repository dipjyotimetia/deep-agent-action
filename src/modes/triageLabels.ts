/**
 * The GitHub labels behind the triage lifecycle. They live apart from triage.ts so
 * config.ts can import them without an import cycle.
 */
export interface TriageLabels {
  needsTriage: string;
  needsReproduction: string;
  unableToReproduce: string;
  unableToFix: string;
  needsMaintainer: string;
  fixProposed: string;
  notActionable: string;
  skipped: string;
  failed: string;
  /** A maintainer-applied trigger, not an authoritative lifecycle state. */
  run: string;
}

export const DEFAULT_TRIAGE_LABELS: TriageLabels = {
  needsTriage: "triage: needs triage",
  needsReproduction: "triage: needs reproduction",
  unableToReproduce: "triage: unable to reproduce",
  unableToFix: "triage: unable to fix",
  needsMaintainer: "triage: needs maintainer",
  fixProposed: "triage: fix proposed",
  notActionable: "triage: not actionable",
  skipped: "triage: skipped",
  failed: "triage: failed",
  run: "triage: run",
};
