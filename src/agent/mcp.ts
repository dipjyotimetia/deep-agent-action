import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@actions/core";
import { z } from "zod";
import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import type { DynamicStructuredTool } from "@langchain/core/tools";
import { buildDockerMcpArgs, dockerClientEnv, killContainer } from "./shellExec.js";
import { errorMessage } from "../errors.js";

/**
 * Light structural check: the config must be a plain object — either the
 * documented `{ mcpServers: { ... } }` form or a flat `{ name: connection }`
 * map, both of which `MultiServerMCPClient` accepts. We deliberately don't model
 * the full server-config union here (it would drift from the library); the
 * constructor still validates the details.
 */
const McpConfigSchema = z.looseObject({});

export interface McpHandle {
  tools: DynamicStructuredTool[];
  close: () => Promise<void>;
}

/** Where stdio MCP servers run when the workflow sandboxes its shell. */
export interface McpSandboxOptions {
  image: string;
  network: "none" | "bridge";
  workspace: string;
}

type Connection = Record<string, unknown> & {
  command?: unknown;
  args?: unknown;
  env?: unknown;
  mode?: unknown;
  transport?: unknown;
  type?: unknown;
};

interface StdioConnection extends Connection {
  command: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function isStdio(server: Connection): server is StdioConnection {
  return (
    typeof server.command === "string" && (server.transport ?? server.type ?? "stdio") === "stdio"
  );
}

/** Keep only string env entries. Non-strings are dropped instead of cast through. */
function stringEnv(value: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(asRecord(value))) {
    if (typeof entry === "string") env[key] = entry;
  }
  return env;
}

/**
 * Rewrite each stdio server to run in its own container, so a compromised or
 * misused server can't reach the action's secrets. Pure. HTTP servers already run
 * elsewhere, and a server configured as `docker` chose its own container, so
 * neither is changed.
 */
export function sandboxMcpConfig(
  config: Record<string, unknown>,
  sandbox: McpSandboxOptions & { home: string; prefix: string; uid?: number; gid?: number },
  clientEnv: Record<string, string> = {},
): { config: Record<string, unknown>; containers: string[]; selfContained: string[] } {
  const containers: string[] = [];
  const selfContained: string[] = [];
  const nested = "mcpServers" in config;
  const servers = nested ? asRecord(config.mcpServers) : config;

  const rewritten = Object.fromEntries(
    Object.entries(servers).map(([serverName, value]) => {
      const server = asRecord(value) as Connection;
      if (!isStdio(server)) return [serverName, value];
      if (server.command === "docker") {
        selfContained.push(serverName);
        return [serverName, value];
      }
      const name = `${sandbox.prefix}-${serverName.replace(/[^A-Za-z0-9_.-]/g, "-")}`;
      containers.push(name);
      const env = stringEnv(server.env);
      const { cwd: _cwd, ...rest } = server;
      return [
        serverName,
        {
          ...rest,
          command: "docker",
          args: buildDockerMcpArgs({
            name,
            image: sandbox.image,
            network: sandbox.network,
            workspace: sandbox.workspace,
            home: sandbox.home,
            uid: sandbox.uid,
            gid: sandbox.gid,
            envNames: Object.keys(env),
            command: server.command,
            args: Array.isArray(server.args) ? server.args.map(String) : [],
          }),
          env: { ...clientEnv, ...env },
        },
      ];
    }),
  );
  return {
    config: nested ? { ...config, mcpServers: rewritten } : rewritten,
    containers,
    selfContained,
  };
}

const EMPTY: McpHandle = { tools: [], close: async () => {} };

/**
 * Adapt workflow `mcp_config` to @langchain/mcp-adapters v2 defaults without
 * breaking existing 1.x-era server configs:
 * - keep tool names unprefixed (v2 defaults to `server_tool`)
 * - default stdio servers to `mode: "legacy"` (v2 `auto`/`modern` hangs on
 *   newline-framed SDK 1 servers still common in the wild)
 * - treat connection failures as skippable unless the workflow opted into throw
 */
export function normalizeMcpClientConfig(
  config: Record<string, unknown>,
  opts: { optional?: boolean } = {},
): Record<string, unknown> {
  const nested = "mcpServers" in config;
  const servers = asRecord(nested ? config.mcpServers : config);
  const rewritten = Object.fromEntries(
    Object.entries(servers).map(([name, value]) => {
      const server = asRecord(value) as Connection;
      if (!isStdio(server)) return [name, value];
      if (server.mode != null) return [name, value];
      return [name, { ...server, mode: "legacy" }];
    }),
  );

  const top: Record<string, unknown> = nested
    ? { ...config, mcpServers: rewritten }
    : { ...rewritten };

  // Only fill defaults when the workflow omitted them.
  if (top.prefixToolNameWithServerName === undefined) {
    top.prefixToolNameWithServerName = false;
  }
  // A required server that can't connect must fail the run, not leave the
  // agent improvising without the tools the workflow configured.
  if (top.onConnectionError === undefined && top.throwOnLoadError === undefined) {
    top.onConnectionError = opts.optional ? "ignore" : "throw";
  }
  return top;
}

/**
 * Load tools from MCP servers described by an `mcp_config` JSON string
 * (`{ "mcpServers": { name: { command, args, env } | { url } } }`).
 *
 * By default the configured servers are required: invalid JSON or a server
 * that fails to connect fails the run before any model call. With `optional`
 * (`mcp_optional: true`) those log a warning and yield no tools instead. The
 * config is workflow-author-controlled (not from untrusted issue text).
 */
export async function loadMcpTools(
  configJson: string,
  sandbox?: McpSandboxOptions,
  opts: { optional?: boolean } = {},
): Promise<McpHandle> {
  if (!configJson.trim()) return EMPTY;
  const fail = (message: string): McpHandle => {
    if (!opts.optional)
      throw new Error(`${message} Set mcp_optional: true to run without MCP tools.`);
    core.warning(message);
    return EMPTY;
  };

  let parsed: unknown;
  try {
    parsed = JSON.parse(configJson);
  } catch (err) {
    return fail(`Invalid mcp_config JSON (${errorMessage(err)}).`);
  }

  if (!McpConfigSchema.safeParse(parsed).success) {
    return fail('Invalid mcp_config: expected a JSON object (e.g. { "mcpServers": { ... } }).');
  }

  let config = parsed as Record<string, unknown>;
  let containers: string[] = [];
  let home: string | undefined;
  if (sandbox) {
    home = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "deep-agent-mcp-home-"));
    const result = sandboxMcpConfig(
      config,
      {
        ...sandbox,
        home,
        prefix: `deep-agent-mcp-${randomUUID().slice(0, 8)}`,
        uid: process.getuid?.(),
        gid: process.getgid?.(),
      },
      dockerClientEnv(),
    );
    config = result.config;
    containers = result.containers;
    for (const name of result.selfContained) {
      core.warning(
        `MCP server "${name}" sets its own docker command, so its flags decide its isolation.`,
      );
    }
  }

  config = normalizeMcpClientConfig(config, opts);

  let client: MultiServerMCPClient | undefined;
  const close = async () => {
    await client?.close().catch(() => {});
    await Promise.all(containers.map(killContainer));
    if (home) rmSync(home, { recursive: true, force: true });
  };
  try {
    // Workflows write `mcp_config` in the adapter's 1.x shape, so this overload is the right one.
    // eslint-disable-next-line typescript/no-deprecated
    client = new MultiServerMCPClient(
      config as ConstructorParameters<typeof MultiServerMCPClient>[0],
    );
    const tools = await client.listTools();
    core.info(
      `Loaded ${tools.length} MCP tool(s)${tools.length ? `: ${tools.map((t) => t.name).join(", ")}` : ""}.`,
    );
    return { tools, close };
  } catch (err) {
    // A server may have started before another failed; don't leave it running.
    await close();
    return fail(`Failed to load MCP tools: ${errorMessage(err)}.`);
  }
}
