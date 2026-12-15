import * as core from "@actions/core";
import { createAppAuth } from "@octokit/auth-app";
import { makeOctokit } from "./client.js";

export interface TokenResult {
  token: string;
  source: "app" | "github_token";
  /** The GitHub App slug, when minted via an App (used for commit identity). */
  appSlug?: string;
  /**
   * Login that comments made with this token appear under, when known:
   * `<slug>[bot]` for an App, `github-actions[bot]` for the workflow token, or a
   * personal access token's user. Used to recognize the action's own comments.
   */
  login?: string;
}

export const GITHUB_ACTIONS_LOGIN = "github-actions[bot]";

/**
 * Work out who a token comments as. Only an App or a personal access token can
 * read `/user`; the workflow's GITHUB_TOKEN is refused there, which identifies it.
 */
export async function resolveTokenLogin(
  octokit: { rest: { users: { getAuthenticated: () => Promise<{ data: { login?: string } }> } } },
  result: Pick<TokenResult, "source" | "appSlug">,
): Promise<string | undefined> {
  if (result.source === "app") return result.appSlug ? `${result.appSlug}[bot]` : undefined;
  try {
    const { data } = await octokit.rest.users.getAuthenticated();
    return data.login || GITHUB_ACTIONS_LOGIN;
  } catch {
    return GITHUB_ACTIONS_LOGIN;
  }
}

/** Normalize a PEM private key that may arrive with escaped newlines. */
function normalizePrivateKey(key: string): string {
  return key.includes("\\n") ? key.replace(/\\n/g, "\n") : key;
}

/**
 * Resolve a token for the run.
 *
 * Preferred: mint a short-lived, least-privilege GitHub App installation token
 * (app JWT → repo installation lookup → scoped installation token). The token
 * is masked and discarded with the process.
 *
 * Fallback: a provided `github_token`/`GITHUB_TOKEN`. NOTE: PRs opened with the
 * default `GITHUB_TOKEN` do not trigger downstream workflow runs, so the App
 * path is required for the agent's PRs to run the repo's CI.
 */
export async function resolveToken(params: {
  owner: string;
  repo: string;
  appId?: string;
  privateKey?: string;
  githubToken?: string;
}): Promise<TokenResult> {
  const { owner, repo, appId, privateKey, githubToken } = params;

  if (appId && privateKey) {
    core.setSecret(privateKey);
    const auth = createAppAuth({ appId, privateKey: normalizePrivateKey(privateKey) });

    // 1) App JWT to discover the installation on this repo.
    const appJwt = await auth({ type: "app" });
    core.setSecret(appJwt.token);
    const appOctokit = makeOctokit(appJwt.token);
    const { data: installation } = await appOctokit.rest.apps.getRepoInstallation({ owner, repo });

    // The installation names its App; `getAuthenticated` is a second source.
    let appSlug: string | undefined = installation.app_slug || undefined;
    if (!appSlug) {
      try {
        const { data: app } = await appOctokit.rest.apps.getAuthenticated();
        appSlug = app?.slug;
      } catch {
        // Non-fatal; commits then use the github-actions[bot] identity.
      }
    }

    // 2) Installation token scoped to the minimum required permissions.
    const installationAuth = await auth({
      type: "installation",
      installationId: installation.id,
      permissions: { contents: "write", issues: "write", pull_requests: "write" },
    });

    core.setSecret(installationAuth.token);
    return {
      token: installationAuth.token,
      source: "app",
      appSlug,
      login: appSlug ? `${appSlug}[bot]` : undefined,
    };
  }

  if (githubToken) {
    core.setSecret(githubToken);
    return { token: githubToken, source: "github_token" };
  }

  throw new Error(
    "No credentials available. Provide a GitHub App (app_id + app_private_key) or a github_token input.",
  );
}
