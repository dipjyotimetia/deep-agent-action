import { describe, expect, test } from "bun:test";
import { parseContext, parseEventName } from "../src/github/context.js";
import { makeRaw } from "./mockContext.js";

describe("parseEventName", () => {
  test("keeps a supported webhook name and maps the rest to other", () => {
    expect(parseEventName("issues")).toBe("issues");
    expect(parseEventName("push")).toBe("other");
  });
});

describe("parseContext", () => {
  test("rebuilds the text before an edit from the payload's changes", () => {
    const issueEdit = parseContext(
      makeRaw({
        eventName: "issues",
        payload: {
          action: "edited",
          issue: { number: 3, title: "Bug", body: "@agent fix it", labels: [] },
          changes: { body: { from: "fix it" } },
        },
      }),
    );
    expect(issueEdit.previousTriggerText).toBe("Bug\n\nfix it");

    const commentEdit = parseContext(
      makeRaw({
        payload: {
          action: "edited",
          issue: { number: 3, labels: [] },
          comment: { id: 1, body: "@agent go" },
          changes: { body: { from: "go" } },
        },
      }),
    );
    expect(commentEdit.previousTriggerText).toBe("go");

    // No `changes`: treated as unchanged.
    const bare = parseContext(
      makeRaw({
        payload: {
          action: "edited",
          issue: { number: 3, labels: [] },
          comment: { id: 1, body: "@agent go" },
        },
      }),
    );
    expect(bare.previousTriggerText).toBe("@agent go");
    expect(parseContext(makeRaw()).previousTriggerText).toBeUndefined();
  });

  test("normalizes an issue_comment event", () => {
    const ctx = parseContext(makeRaw());
    expect(ctx.owner).toBe("acme");
    expect(ctx.repo).toBe("widgets");
    expect(ctx.entityNumber).toBe(12);
    expect(ctx.isPR).toBe(false);
    expect(ctx.triggerText).toBe("@agent please fix");
    expect(ctx.commentId).toBe(555);
    expect(ctx.labels).toEqual(["bug"]);
  });

  test("detects a PR via issue.pull_request on an issue_comment", () => {
    const ctx = parseContext(
      makeRaw({
        payload: {
          action: "created",
          issue: { number: 9, pull_request: {}, labels: [] },
          comment: { id: 1, body: "@agent go" },
        },
      }),
    );
    expect(ctx.isPR).toBe(true);
    expect(ctx.entityNumber).toBe(9);
  });

  test("extracts head/base repo + refs for a pull_request event", () => {
    const ctx = parseContext(
      makeRaw({
        eventName: "pull_request",
        payload: {
          action: "opened",
          pull_request: {
            number: 7,
            title: "Add feature",
            body: "@agent review",
            head: { ref: "feature", repo: { full_name: "mallory/widgets" } },
            base: { ref: "main", repo: { full_name: "acme/widgets" } },
            labels: [],
          },
        },
      }),
    );
    expect(ctx.isPR).toBe(true);
    expect(ctx.prHeadRepoFullName).toBe("mallory/widgets");
    expect(ctx.prBaseRepoFullName).toBe("acme/widgets");
    expect(ctx.prHeadRef).toBe("feature");
    expect(ctx.triggerText).toContain("@agent review");
  });

  test("captures the label just added on a labeled issues event", () => {
    const ctx = parseContext(
      makeRaw({
        eventName: "issues",
        payload: {
          action: "labeled",
          issue: { number: 3, title: "Bug", labels: [{ name: "bug" }, { name: "agent-auto" }] },
          label: { name: "agent-auto" },
        },
      }),
    );
    expect(ctx.eventLabel).toBe("agent-auto");
    expect(ctx.eventAssignee).toBeUndefined();
  });

  test("normalizes a failed workflow_run against an associated PR", () => {
    const ctx = parseContext(
      makeRaw({
        eventName: "workflow_run",
        actor: "github-actions[bot]",
        payload: {
          action: "completed",
          workflow_run: {
            id: 99,
            conclusion: "failure",
            head_branch: "fix-ci",
            actor: { login: "alice" },
            pull_requests: [
              {
                number: 44,
                head: {
                  ref: "fix-ci",
                  sha: "abc",
                  repo: {
                    id: 1,
                    url: "https://api.github.com/repos/acme/widgets",
                    name: "widgets",
                  },
                },
                base: {
                  ref: "main",
                  sha: "def",
                  repo: {
                    id: 1,
                    url: "https://api.github.com/repos/acme/widgets",
                    name: "widgets",
                  },
                },
              },
            ],
            head_repository: { full_name: "acme/widgets" },
            repository: { full_name: "acme/widgets" },
          },
        },
      }),
    );
    expect(ctx.actor).toBe("alice");
    expect(ctx.workflowRunConclusion).toBe("failure");
    expect(ctx.isPR).toBe(true);
    expect(ctx.entityNumber).toBe(44);
    expect(ctx.prHeadRef).toBe("fix-ci");
    expect(ctx.prHeadRepoFullName).toBe("acme/widgets");
    expect(ctx.prBaseRepoFullName).toBe("acme/widgets");
  });

  test("workflow_run fork detection reads the run's head repository, not the PR RepoRef", () => {
    const repoRef = { id: 2, url: "https://api.github.com/repos/mallory/widgets", name: "widgets" };
    const ctx = parseContext(
      makeRaw({
        eventName: "workflow_run",
        payload: {
          action: "completed",
          workflow_run: {
            conclusion: "failure",
            head_branch: "evil",
            pull_requests: [
              {
                number: 45,
                head: { ref: "evil", sha: "a", repo: repoRef },
                base: { ref: "main", sha: "b", repo: repoRef },
              },
            ],
            head_repository: { full_name: "mallory/widgets" },
            repository: { full_name: "acme/widgets" },
          },
        },
      }),
    );
    expect(ctx.prHeadRepoFullName).toBe("mallory/widgets");
    expect(ctx.prBaseRepoFullName).toBe("acme/widgets");
  });

  test("captures the assignee just added on an assigned issues event", () => {
    const ctx = parseContext(
      makeRaw({
        eventName: "issues",
        payload: {
          action: "assigned",
          issue: { number: 3, title: "Bug", labels: [] },
          assignee: { login: "deep-agent-bot" },
        },
      }),
    );
    expect(ctx.eventAssignee).toBe("deep-agent-bot");
    expect(ctx.eventLabel).toBeUndefined();
  });

  test("maps an unsupported webhook name to other before routing", () => {
    expect(parseContext(makeRaw({ eventName: "push" })).eventName).toBe("other");
  });
});

describe("review events", () => {
  test("a submitted review's body is the trigger text, on a PR", () => {
    const ctx = parseContext(
      makeRaw({
        eventName: "pull_request_review",
        payload: {
          action: "submitted",
          review: { body: "@agent tighten the error handling" },
          pull_request: {
            number: 4,
            head: { ref: "f", repo: { full_name: "acme/widgets" } },
            labels: [],
          },
        },
      }),
    );
    expect(ctx.eventName).toBe("pull_request_review");
    expect(ctx.isPR).toBe(true);
    expect(ctx.entityNumber).toBe(4);
    expect(ctx.triggerText).toBe("@agent tighten the error handling");
  });

  test("an inline review comment carries its file, lines and hunk", () => {
    const ctx = parseContext(
      makeRaw({
        eventName: "pull_request_review_comment",
        payload: {
          action: "created",
          comment: {
            id: 9,
            body: "@agent rename this",
            path: "src/a.ts",
            line: 12,
            start_line: 10,
            diff_hunk: "@@ -1 +1 @@\n+const x = 1;",
          },
          pull_request: { number: 4, labels: [] },
        },
      }),
    );
    expect(ctx.reviewCommentLocation).toEqual({
      path: "src/a.ts",
      line: 12,
      startLine: 10,
      diffHunk: "@@ -1 +1 @@\n+const x = 1;",
    });
    expect(parseContext(makeRaw()).reviewCommentLocation).toBeUndefined();
  });
});
