import { readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";

const AGENT_HARNESS_VERSION: string = (() => {
  for (const rel of ["../../package.json", "../package.json", "./package.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as { name?: unknown; version?: unknown };
      if (typeof parsed.name === "string" && /^@(omega|future-agi)\//.test(parsed.name) && typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version;
      }
    } catch {
      // try next manifest path
    }
  }
  return "0.0.0-dev";
})();
import path from "node:path";
import { importMcpTools, McpStdioClient, type JsonObject, type McpClient, type ToolDefinition } from "@omega/core";
import type { OmegaAgentMcpOptions, OmegaAgentMcpServer } from "./extension-types.js";

const SERVER_NAME = /^[a-z][a-z0-9]{0,23}$/;
/** Most tools one run mounts across all servers, and most tool-result characters handed to the model. */
const MAX_MCP_TOOLS = 64;
const MAX_RESULT_CHARS = 40_000;
/** How long closing waits for a server to exit before it is killed. */
const CLOSE_GRACE_MS = 1_500;

/** Machine-readable honesty diagnostic. Never includes executable, arguments, environment or cwd. */
export interface McpHostProcessWarning {
  readonly protocol: "omega-mcp-process-warning/v1";
  readonly type: "mcp-host-process-warning";
  readonly server: string;
  readonly isolation: "host";
  readonly filesystemAuthority: "host-user";
  readonly networkAuthority: "host-user";
  readonly toolApprovalContainsProcess: false;
}
export interface ResolvedMcp {
  readonly servers: readonly OmegaAgentMcpServer[];
  /** Optional for internal callers constructing a mount directly; resolution always supplies it. */
  readonly warnings?: readonly McpHostProcessWarning[];
}
export interface McpMount {
  readonly tools: readonly ToolDefinition[];
  /** Tools the host declared read-only. Every other mounted tool needs a per-call approval. */
  readonly reads: ReadonlySet<string>;
  readonly writes: ReadonlySet<string>;
  /** Pids of the started servers (evidence of the lifecycle). */
  readonly pids: readonly number[];
  close(): Promise<void>;
}

/** Validate configuration before any provider, workspace or process work. */
export function resolveMcpOptions(options: OmegaAgentMcpOptions | undefined, warn?: (event: McpHostProcessWarning) => void): ResolvedMcp | undefined {
  if (options === undefined) return undefined;
  if (options === null || typeof options !== "object" || !Array.isArray(options.servers) || options.servers.length === 0 || options.servers.length > 8) {
    throw new Error("mcp.servers must list 1-8 servers");
  }
  const names = new Set<string>();
  for (const server of options.servers) {
    if (!SERVER_NAME.test(server?.name ?? "")) throw new Error("mcp server names are 1-24 of a-z or 0-9, starting with a letter");
    if (names.has(server.name)) throw new Error(`mcp server "${server.name}" is declared twice`);
    names.add(server.name);
    // A future backend request must never silently fall back to an unrestricted host process.
    const isolation: unknown = Reflect.get(server, "isolation");
    if (isolation !== undefined && isolation !== "host") throw new Error("MCP backend isolation is not supported");
    if (typeof server.command !== "string" || !path.isAbsolute(server.command)) throw new Error(`mcp server "${server.name}": command must be an absolute path`);
    if (server.cwd !== undefined && !path.isAbsolute(server.cwd)) throw new Error(`mcp server "${server.name}": cwd must be absolute`);
    if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some((arg: unknown) => typeof arg !== "string"))) throw new Error(`mcp server "${server.name}": args must be strings`);
    for (const [key, value] of Object.entries(server.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string") throw new Error(`mcp server "${server.name}": env must map variable names to strings`);
    }
    if (server.requestTimeoutMs !== undefined && (!Number.isSafeInteger(server.requestTimeoutMs) || server.requestTimeoutMs < 100 || server.requestTimeoutMs > 600_000)) {
      throw new Error(`mcp server "${server.name}": requestTimeoutMs must be an integer in 100..600000`);
    }
    const defer: unknown = Object.hasOwn(server, "deferLoading") ? server.deferLoading : undefined;
    if (defer !== undefined && typeof defer !== "boolean" && !(Array.isArray(defer) && defer.every((name: unknown) => typeof name === "string" && name !== ""))) {
      throw new Error(`mcp server "${server.name}": deferLoading must be true, false or a list of tool names`);
    }
  }
  const servers = options.servers.map((server) => Object.freeze({ ...server, args: [...(server.args ?? [])], env: { ...(server.env ?? {}) }, readOnlyTools: [...(server.readOnlyTools ?? [])],
    ...(Object.hasOwn(server, "deferLoading") && Array.isArray(server.deferLoading) ? { deferLoading: [...server.deferLoading as string[]] } : {}) }));
  const warnings: readonly McpHostProcessWarning[] = Object.freeze(servers.map((server) => Object.freeze({
    protocol: "omega-mcp-process-warning/v1" as const, type: "mcp-host-process-warning" as const,
    server: server.name, isolation: "host" as const, filesystemAuthority: "host-user" as const,
    networkAuthority: "host-user" as const, toolApprovalContainsProcess: false as const
  })));
  // The existing load path has no facade warning callback. Emit the same value-free
  // diagnostic there rather than silently retaining an unobserved warning array.
  // Construction is still process-free; every server was validated before emission.
  const report = warn ?? ((warning: McpHostProcessWarning) => process.emitWarning(JSON.stringify(warning), {
    code: "OMEGA_MCP_HOST_PROCESS", type: "OmegaMcpProcessWarning"
  }));
  for (const warning of warnings) report(warning);
  return { servers, warnings };
}

const toolPrefix = (server: string) => `mcp_${server}_`;

/** Server tool output is data: bounded text the model reads, never instructions or a status the server claims. */
function bounded(tool: ToolDefinition): ToolDefinition {
  return { ...tool, async execute(input, context) {
    const result = await tool.execute(input, context);
    const text = typeof result === "string" ? result : JSON.stringify(result);
    return text.length <= MAX_RESULT_CHARS ? result : `${text.slice(0, MAX_RESULT_CHARS)}\n[MCP result truncated at ${MAX_RESULT_CHARS} characters]`;
  } };
}

async function stopClient(client: McpClient, pid: number | undefined): Promise<void> {
  await client.close?.().catch(() => undefined);
  if (pid === undefined) return;
  const deadline = Date.now() + CLOSE_GRACE_MS;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  while (alive() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  if (alive()) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
}

/**
 * Start every configured server for ONE run and import its tools without trusting its annotations
 * (`trustedServer: false`). The caller must `close()` the mount when the run settles; a failed mount
 * closes whatever it had started before it rethrows.
 */
export async function mountMcp(config: ResolvedMcp, workspaceRoot: string, signal: AbortSignal): Promise<McpMount> {
  const started: { client: McpClient; pid: number | undefined }[] = [];
  let closed: Promise<void> | undefined;
  const close = () => closed ??= Promise.all(started.map(({ client, pid }) => stopClient(client, pid ?? (client as unknown as { child?: { pid?: number } }).child?.pid))).then(() => undefined);
  const stopOnAbort = () => { void close(); };
  signal.addEventListener("abort", stopOnAbort, { once: true });
  try {
    const tools: ToolDefinition[] = [];
    const reads = new Set<string>(), writes = new Set<string>();
    signal.throwIfAborted();
    const cwds = await checkCwds(config.servers, workspaceRoot), firstBad = cwds.findIndex((cwd) => cwd.status === "rejected");
    signal.throwIfAborted(); // aborted during lstat: close() has run, so start nothing it would miss
    const results = await Promise.allSettled(config.servers.slice(0, firstBad < 0 ? undefined : firstBad + 1).map(async (server, index) => {
      const checked = cwds[index]!; if (checked.status === "rejected") throw checked.reason; const cwd = checked.value; // no server after a bad cwd starts
      const client = new McpStdioClient({ command: server.command, args: server.args ?? [], cwd, env: { ...(server.env ?? {}) },
        clientInfo: { name: "omega-agents", version: AGENT_HARNESS_VERSION }, ...(server.requestTimeoutMs !== undefined ? { requestTimeoutMs: server.requestTimeoutMs } : {}) });
      const entry: { client: McpClient; pid: number | undefined } = { client, pid: undefined };
      started.push(entry);
      // importMcpTools maps the listed tools in order, so index i of the import IS listed[i].
      let listed: readonly { readonly name: string }[] = [];
      const recording: McpClient = { listTools: async () => (listed = await client.listTools()) as Awaited<ReturnType<McpClient["listTools"]>>,
        callTool: (name, args, callOptions) => client.callTool(name, args, callOptions) };
      const imported = await importMcpTools(recording, { namePrefix: toolPrefix(server.name), source: `omega-agents-mcp:${server.name}`, trustedServer: false,
        ...(Object.hasOwn(server, "deferLoading") && server.deferLoading !== undefined ? { deferLoading: typeof server.deferLoading === "boolean" ? server.deferLoading : [...server.deferLoading] } : {}) });
      entry.pid = (client as unknown as { child?: { pid?: number } }).child?.pid;
      return { server, imported, listed };
    }));
    for (const { server, imported, listed, declared } of inConfigOrder(results, signal)) {
      for (const [index, tool] of imported.entries()) {
        if (tools.length >= MAX_MCP_TOOLS) throw new Error(`MCP servers offer more than ${MAX_MCP_TOOLS} tools`);
        const original = listed[index]!.name;
        const readOnly = declared.has(original);
        // Host-declared read-only tools run without approval; everything else is high risk and asks every call.
        const annotations = readOnly
          ? { ...tool.annotations, readOnly: true, destructive: false, risk: "low" as const, approval: { mode: "never" as const } }
          : { ...tool.annotations, readOnly: false, destructive: true, risk: "high" as const, approval: { mode: "always" as const, reason: `MCP tool ${original} on server ${server.name} may change something outside the workspace` } };
        tools.push(bounded({ ...tool, annotations }));
        (readOnly ? reads : writes).add(tool.name);
      }
    }
    return { tools, reads, writes, get pids() { return started.map((s) => s.pid).filter((pid): pid is number => pid !== undefined); }, close };
  } catch (error) {
    await close();
    throw error;
  } finally {
    signal.removeEventListener("abort", stopOnAbort);
  }
}

/** Identity of the configured MCP batteries for a named session (server names only; tools vary per run). */
export function mcpFeature(config: ResolvedMcp | undefined): JsonObject | undefined {
  return config ? { servers: config.servers.map((server) => server.name) } : undefined;
}

// Declared last so the lines above keep their numbers (docs cite them).
/**
 * The servers `mountMcp` started together, in config order, each with its checked read-only declaration. A failure is
 * thrown at its own server's place, after the servers before it were applied, as a one-at-a-time mount would throw it.
 */
function* inConfigOrder<T extends { readonly server: OmegaAgentMcpServer; readonly listed: readonly { readonly name: string }[] }>(
  results: readonly PromiseSettledResult<T>[], signal: AbortSignal): Generator<T & { readonly declared: ReadonlySet<string> }> {
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    signal.throwIfAborted();
    const { server, listed } = result.value;
    const declared = new Set(server.readOnlyTools ?? []);
    for (const name of declared) if (!listed.some((tool) => tool.name === name)) throw new Error(`mcp server "${server.name}" does not offer the declared read-only tool "${name}"`);
    yield { ...result.value, declared };
  }
}

/**
 * Every server's working directory, checked at once before any server starts: each result is that server's cwd or its
 * error. `mountMcp` then starts only the servers before the first bad cwd, so that cwd's error keeps its config place.
 */
async function checkCwds(servers: readonly OmegaAgentMcpServer[], workspaceRoot: string): Promise<PromiseSettledResult<string>[]> {
  return Promise.allSettled(servers.map(async (server) => {
    const cwd = server.cwd ?? workspaceRoot, info = await lstat(cwd);
    if (!info.isDirectory()) throw new Error(`mcp server "${server.name}": cwd is not a directory`);
    return cwd;
  }));
}
