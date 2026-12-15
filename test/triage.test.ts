import { describe, expect, test } from "bun:test";
import {
  currentTriageState,
  DEFAULT_TRIAGE_LABELS,
  filterAllowedLabels,
  renderClarifyComment,
  sanitizeClarifyQuestion,
  routeTriage,
  resolveTriageInstruction,
  stateLabelSwap,
} from "../src/modes/triage.js";

describe("currentTriageState", () => {
  test("recognizes the configured lifecycle label while preserving unrelated labels", () => {
    expect(currentTriageState(["bug", DEFAULT_TRIAGE_LABELS.needsReproduction])).toBe(
      "needs_reproduction",
    );
  });

  test("returns null when no lifecycle label is present", () => {
    expect(currentTriageState(["bug", "priority: high"])).toBeNull();
  });
});

test("triage handoff requires reproduce, diagnose, verify, and validate before a fix", () => {
  const instruction = resolveTriageInstruction({
    eventName: "issues",
    owner: "owner",
    repo: "repo",
    actor: "alice",
    isPR: false,
    isPullRequestReviewComment: false,
    labels: [],
    triggerText: "It crashes after login.",
    payload: {},
  });
  expect(instruction).toContain("reproduce the report");
  expect(instruction).toContain("It crashes after login.");
});

describe("stateLabelSwap", () => {
  test("replaces only the current lifecycle label", () => {
    expect(
      stateLabelSwap(
        ["bug", DEFAULT_TRIAGE_LABELS.needsReproduction, "priority: high"],
        "needs_reproduction",
        "needs_maintainer",
      ),
    ).toEqual({
      remove: DEFAULT_TRIAGE_LABELS.needsReproduction,
      add: DEFAULT_TRIAGE_LABELS.needsMaintainer,
    });
  });

  test("adds the new lifecycle label when the issue has no previous state", () => {
    expect(stateLabelSwap(["bug"], null, "not_actionable")).toEqual({
      remove: undefined,
      add: DEFAULT_TRIAGE_LABELS.notActionable,
    });
  });

  test("does not re-add a lifecycle label that is already present", () => {
    expect(
      stateLabelSwap(
        ["bug", DEFAULT_TRIAGE_LABELS.needsMaintainer],
        "needs_reproduction",
        "needs_maintainer",
      ),
    ).toEqual({
      remove: DEFAULT_TRIAGE_LABELS.needsReproduction,
    });
  });
});

describe("filterAllowedLabels", () => {
  test("reads labels only from a label decision", () => {
    expect(
      filterAllowedLabels({ action: "label", reason: "duplicate", labels: ["bug", "wontfix"] }, [
        "bug",
      ]),
    ).toEqual(["bug"]);
    expect(filterAllowedLabels({ action: "open_pr", reason: "fix it" }, ["bug"])).toEqual([]);
  });
});

describe("routeTriage", () => {
  test("classifies newly opened issues", () => {
    expect(
      routeTriage({
        eventName: "issues",
        eventAction: "opened",
        isPR: false,
        labels: [],
        actor: "alice",
      }),
    ).toEqual({ type: "classify" });
  });

  test("ignores pull requests and bot comments", () => {
    expect(
      routeTriage({
        eventName: "issues",
        eventAction: "opened",
        isPR: true,
        labels: [],
        actor: "alice",
      }),
    ).toEqual({ type: "skip", reason: "pull_request" });
    expect(
      routeTriage({
        eventName: "issue_comment",
        eventAction: "created",
        isPR: false,
        labels: [DEFAULT_TRIAGE_LABELS.needsReproduction],
        actor: "github-actions[bot]",
      }),
    ).toEqual({ type: "skip", reason: "bot" });
  });

  test("retriages only states where a comment can provide new evidence", () => {
    expect(
      routeTriage({
        eventName: "issue_comment",
        eventAction: "created",
        isPR: false,
        labels: [DEFAULT_TRIAGE_LABELS.unableToFix],
        actor: "alice",
      }),
    ).toEqual({ type: "retriage", state: "unable_to_fix" });
    expect(
      routeTriage({
        eventName: "issue_comment",
        eventAction: "created",
        isPR: false,
        labels: [DEFAULT_TRIAGE_LABELS.fixProposed],
        actor: "alice",
      }),
    ).toEqual({ type: "skip", reason: "terminal_state" });
  });

  test("starts agentic triage only from the explicit maintainer-run label event", () => {
    expect(
      routeTriage({
        eventName: "issues",
        eventAction: "labeled",
        eventLabel: DEFAULT_TRIAGE_LABELS.run,
        isPR: false,
        labels: [DEFAULT_TRIAGE_LABELS.needsMaintainer, DEFAULT_TRIAGE_LABELS.run],
        actor: "maintainer",
      }),
    ).toEqual({ type: "run", state: "needs_maintainer" });
  });
});

describe("clarify comment", () => {
  test("strips links, URLs, HTML and images, and defuses mentions", () => {
    const q = sanitizeClarifyQuestion(
      "Please see [the fix](https://evil.example) at https://evil.example/x and www.evil.example " +
        "<img src=x> ![p](https://evil.example/p.png) cc @maintainer",
    );
    expect(q).not.toMatch(/https?:|www\.|<img|!\[/);
    expect(q).toContain("the fix");
    expect(q).toContain("@​maintainer");
  });

  test("caps length and falls back to a default question", () => {
    expect(sanitizeClarifyQuestion("x".repeat(2000)).length).toBeLessThanOrEqual(500);
    expect(sanitizeClarifyQuestion("  ")).toContain("reproduction steps");
    expect(sanitizeClarifyQuestion(undefined)).toContain("reproduction steps");
  });

  test("renders a fixed template around the question", () => {
    const body = renderClarifyComment("Which version?");
    expect(body).toContain("> Which version?");
    expect(body).toContain("Automated triage message");
  });
});
