import { describe, expect, test } from "bun:test";
import { authorizeRun } from "../src/gate.js";
import type { Config } from "../src/types.js";
import { makeContext } from "./mockContext.js";

const config = {
  allowedPermissions: ["write", "admin"],
  allowAutomationActors: false,
  forkAllowLabel: undefined,
} as unknown as Config;

/** Octokit answering the actor-type and permission lookups the gate makes. */
function octokit(opts: { type?: string; permission?: string } = {}) {
  const calls: string[] = [];
  const client = {
    rest: {
      users: {
        getByUsername: async () => {
          calls.push("user");
          return { data: { type: opts.type ?? "User" } };
        },
      },
      repos: {
        getCollaboratorPermissionLevel: async () => {
          calls.push("permission");
          return { data: { permission: opts.permission ?? "write" } };
        },
      },
    },
  };
  return { client: client as any, calls };
}

const forkPr = {
  isPR: true,
  entityNumber: 5,
  prHeadRepoFullName: "outsider/widgets",
  prBaseRepoFullName: "acme/widgets",
};

describe("authorizeRun", () => {
  test("a human with write access is allowed, landing as configured", async () => {
    const { client } = octokit();
    expect(
      await authorizeRun({ octokit: client, ctx: makeContext(), config, triageHandoff: false }),
    ).toEqual({ kind: "allow", forceApproval: false });
  });

  test("a human without the required permission is refused with a reason", async () => {
    const { client } = octokit({ permission: "read" });
    const gate = await authorizeRun({
      octokit: client,
      ctx: makeContext(),
      config,
      triageHandoff: false,
    });
    expect(gate.kind).toBe("refuse");
  });

  test("a bot actor is ignored quietly, not answered", async () => {
    const { client } = octokit();
    const gate = await authorizeRun({
      octokit: client,
      ctx: makeContext({ actor: "renovate[bot]" }),
      config,
      triageHandoff: false,
    });
    expect(gate.kind).toBe("ignore");
  });

  test("a fork PR without the allow label is refused before any actor lookup", async () => {
    const { client, calls } = octokit();
    const gate = await authorizeRun({
      octokit: client,
      ctx: makeContext(forkPr),
      config: { ...config, forkAllowLabel: "agent-ok" },
      triageHandoff: false,
    });
    expect(gate.kind).toBe("refuse");
    expect(calls).toEqual([]);
    const labeled = await authorizeRun({
      octokit: client,
      ctx: makeContext({ ...forkPr, labels: ["agent-ok"] }),
      config: { ...config, forkAllowLabel: "agent-ok" },
      triageHandoff: false,
    });
    expect(labeled.kind).toBe("allow");
  });

  test("a fork workflow_run is refused; a same-repo one lets the bot through behind approval", async () => {
    const { client, calls } = octokit({ type: "Bot" });
    const forkRun = makeContext({
      eventName: "workflow_run",
      actor: "github-actions[bot]",
      payload: {
        workflow_run: {
          head_repository: { full_name: "outsider/widgets" },
          repository: { full_name: "acme/widgets" },
        },
      },
    });
    expect(
      (await authorizeRun({ octokit: client, ctx: forkRun, config, triageHandoff: false })).kind,
    ).toBe("refuse");
    const sameRepo = makeContext({
      eventName: "workflow_run",
      actor: "github-actions[bot]",
      payload: {
        workflow_run: {
          head_repository: { full_name: "acme/widgets" },
          repository: { full_name: "acme/widgets" },
        },
      },
    });
    const gate = await authorizeRun({
      octokit: client,
      ctx: sameRepo,
      config,
      triageHandoff: false,
    });
    expect(gate).toMatchObject({ kind: "allow", forceApproval: true });
    expect(gate.kind === "allow" && gate.note).toContain("github-actions[bot]");
    // Trusted automation skips the permission lookup.
    expect(calls).not.toContain("permission");
  });

  test("allow_automation_actors lets a bot run, forced behind approval", async () => {
    const { client } = octokit({ type: "Bot" });
    const gate = await authorizeRun({
      octokit: client,
      ctx: makeContext({ eventName: "schedule", actor: "github-actions[bot]" }),
      config: { ...config, allowAutomationActors: true },
      triageHandoff: false,
    });
    expect(gate).toMatchObject({ kind: "allow", forceApproval: true });
  });

  test("a triage handoff skips the actor checks triage already ran", async () => {
    const { client, calls } = octokit({ permission: "read" });
    const gate = await authorizeRun({
      octokit: client,
      ctx: makeContext({ eventName: "issues" }),
      config,
      triageHandoff: true,
    });
    expect(gate).toEqual({ kind: "allow", forceApproval: false });
    expect(calls).toEqual([]);
  });
});
