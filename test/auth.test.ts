import { describe, expect, test } from "bun:test";
import { GITHUB_ACTIONS_LOGIN, resolveTokenLogin } from "../src/github/auth.js";
import { GITHUB_ACTIONS_IDENTITY, resolveBotIdentity } from "../src/github/ops.js";

function usersOctokit(getAuthenticated: () => Promise<{ data: { login?: string } }>) {
  return { rest: { users: { getAuthenticated } } };
}

describe("resolveTokenLogin", () => {
  test("an App comments as <slug>[bot]", async () => {
    const octokit = usersOctokit(async () => {
      throw new Error("not called");
    });
    expect(await resolveTokenLogin(octokit, { source: "app", appSlug: "my-agent" })).toBe(
      "my-agent[bot]",
    );
    expect(await resolveTokenLogin(octokit, { source: "app" })).toBeUndefined();
  });

  test("a personal access token comments as its user", async () => {
    const octokit = usersOctokit(async () => ({ data: { login: "octocat" } }));
    expect(await resolveTokenLogin(octokit, { source: "github_token" })).toBe("octocat");
  });

  test("the workflow token, refused by /user, is github-actions[bot]", async () => {
    const octokit = usersOctokit(async () => {
      throw Object.assign(new Error("Resource not accessible by integration"), { status: 403 });
    });
    expect(await resolveTokenLogin(octokit, { source: "github_token" })).toBe(GITHUB_ACTIONS_LOGIN);
  });
});

describe("resolveBotIdentity", () => {
  test("without an App, commits use the fixed github-actions[bot] identity and look nothing up", async () => {
    let lookedUp = false;
    const octokit = {
      rest: {
        users: {
          getByUsername: async () => {
            lookedUp = true;
            return { data: { id: 1 } };
          },
        },
      },
    };
    expect(await resolveBotIdentity(octokit as any, undefined)).toEqual({
      ...GITHUB_ACTIONS_IDENTITY,
    });
    expect(lookedUp).toBe(false);
  });

  test("an App's identity carries its bot user id", async () => {
    const octokit = {
      rest: { users: { getByUsername: async () => ({ data: { id: 42 } }) } },
    };
    expect(await resolveBotIdentity(octokit as any, "my-agent")).toEqual({
      name: "my-agent[bot]",
      email: "42+my-agent[bot]@users.noreply.github.com",
    });
  });
});
