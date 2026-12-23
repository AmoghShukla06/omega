/**
 * The MCP servers `omega mcp add` records, for agents run from code or with `omega run --mcp config`.
 *
 * `omega mcp add` writes user-scope servers to the `mcpServers` array of `<omega home>/config.json`, and
 * `omega chat` bridges them. {@link loadOmegaMcpServers} reads that same array, and
 * {@link connectOmegaMcpServers} starts each server and imports its tools, so any agent can use them.
 * Both are opt-in: nothing here runs unless you call it. Project-scope servers
 * (`<project>/.omega/chat.config.json`) are never read, the same safety floor chat keeps: a checked-in file
 * must not start processes on your machine.
 *
 * @module mcp-config
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createMcpRemoteClient, importMcpTools, McpStdioClient, type McpClient, type McpRemoteTransport } from "./mcp.js";
import type { ToolDefinition } from "./types.js";

/** One entry of the `mcpServers` array in `<omega home>/config.json`, as `omega mcp add` writes it. */
export interface OmegaMcpServerConfig {
  /** The server's name; its tools are imported as `<name>_<tool>`. */
  readonly name: string;
  /** stdio: the command that starts the server. */
  readonly command?: string;
  /** stdio: the command's arguments. */
  readonly args?: readonly string[];
  /** stdio: the server's working directory; absent means the process's current directory. */
  readonly cwd?: string;
  /** stdio: variables granted to the server. An empty value is filled from the caller's environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** http: the server's URL: the Streamable-HTTP endpoint, or the event-stream URL with `transport: "sse"`. */
  readonly url?: string;
  /**
   * http: how to reach `url`. `"http"` (Streamable HTTP) unless set; `"sse"` (the HTTP+SSE transport of protocol version
   * 2024-11-05); `"auto"` (Streamable HTTP, falling back to SSE on a 4xx answer to `initialize`). Any other value means
   * Streamable HTTP, and a command server ignores the field.
   */
  readonly transport?: McpRemoteTransport;
  /** http: the variable that holds the bearer token. */
  readonly authTokenEnv?: string;
  /** http: extra request headers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Believe the server's tool annotations (read-only tools then need no approval). */
  readonly trusted?: boolean;
  /** `false` keeps the entry but starts nothing. */
  readonly enabled?: boolean;
  /** Only these tools, by the server's own names. */
  readonly enabledTools?: readonly string[];
  /** Every tool except these, by the server's own names. */
  readonly disabledTools?: readonly string[];
  /**
   * Load this server's tools on demand through the provider's own tool search: `true` for every tool, or a list of
   * the server's own tool names (before the name prefix). Only a provider with `toolSearch` acts on it; see
   * `importMcpTools`' `deferLoading`. `[]` defers nothing; names the server does not offer are ignored. After
   * `loadOmegaMcpServers` the value is as the file held it; `connectOmegaMcpServers` validates it.
   */
  readonly deferLoading?: boolean | readonly string[];
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * `<omega home>/config.json`, the file `omega mcp add` writes: `$OMEGA_HOME` (else `~/.omega`), under
 * `profiles/<name>` when `$OMEGA_PROFILE` names a profile other than `default`.
 */
export function omegaUserConfigPath(env: Env = process.env): string {
  const override = env.OMEGA_HOME?.trim();
  const base = override ? path.resolve(override) : path.join(homedir(), ".omega");
  const profile = env.OMEGA_PROFILE?.trim().toLowerCase();
  const home = profile && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile) && profile !== "default"
    ? path.join(base, "profiles", profile)
    : base;
  return path.join(home, "config.json");
}

/**
 * Read the user-scope MCP servers. A missing file, or a file with no `mcpServers` array, gives `[]`; a file
 * that is not JSON throws. Entries without a `name` and a `command` or `url` are skipped.
 */
export async function loadOmegaMcpServers(
  options: { readonly env?: Env; readonly configPath?: string } = {}
): Promise<OmegaMcpServerConfig[]> {
  const file = options.configPath ?? omegaUserConfigPath(options.env ?? process.env);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON, so its MCP servers cannot be read.`);
  }
  const entries = raw !== null && typeof raw === "object" ? (raw as { mcpServers?: unknown }).mcpServers : undefined;
  return Array.isArray(entries) ? entries.flatMap((entry) => parseServer(entry)) : [];
}

function parseServer(entry: unknown): OmegaMcpServerConfig[] {
  if (entry === null || typeof entry !== "object") return [];
  const e = entry as Record<string, unknown>;
  if (typeof e.name !== "string" || (typeof e.command !== "string" && typeof e.url !== "string")) return [];
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
  const record = (value: unknown): Record<string, string> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter((pair): pair is [string, string] => typeof pair[1] === "string"))
      : undefined;
  const args = strings(e.args);
  const cwd = typeof e.cwd === "string" ? e.cwd : undefined;
  const env = record(e.env);
  const headers = record(e.headers);
  const enabledTools = strings(e.enabledTools);
  const disabledTools = strings(e.disabledTools);
  // Carried as read: connectOmegaMcpServers validates it, so one bad value fails that server, not the whole file.
  const deferLoading = Object.hasOwn(e, "deferLoading") ? e.deferLoading : undefined;
  return [{
    name: e.name,
    ...(typeof e.command === "string" ? { command: e.command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(typeof e.url === "string" ? { url: e.url } : {}),
    // Carried as read: connectOmegaMcpServers validates it, so one bad value fails that server, not the whole file.
    ...(Object.hasOwn(e, "transport") && e.transport !== undefined ? { transport: e.transport as McpRemoteTransport } : {}),
    ...(typeof e.authTokenEnv === "string" ? { authTokenEnv: e.authTokenEnv } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(typeof e.trusted === "boolean" ? { trusted: e.trusted } : {}),
    ...(typeof e.enabled === "boolean" ? { enabled: e.enabled } : {}),
    ...(enabledTools !== undefined ? { enabledTools } : {}),
    ...(disabledTools !== undefined ? { disabledTools } : {}),
    ...(deferLoading !== undefined ? { deferLoading: deferLoading as boolean | string[] } : {})
  }];
}

/** A server's `deferLoading` as `importMcpTools` takes it; a value that is not a boolean or a list of tool names throws, naming the server. `connectOmegaMcpServers` reports that as the server `failed`. */
function readServerDeferLoading(serverName: string, value: unknown): boolean | string[] | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  if (Array.isArray(value) && value.every((name: unknown) => typeof name === "string" && name !== "")) return [...(value as string[])];
  throw new Error(`MCP server "${serverName}": deferLoading must be true, false or a list of the server's tool names.`);
}

export interface ConnectOmegaMcpServersOptions {
  /** Fills empty `env` placeholders and `authTokenEnv`. Default `process.env`. */
  readonly env?: Env;
  /** Builds each server's client instead of the default `McpStdioClient`, or the remote client `transport` names. */
  readonly clientFactory?: (server: OmegaMcpServerConfig) => McpClient;
}

export interface OmegaMcpServerStatus {
  readonly name: string;
  readonly status: "connected" | "disabled" | "failed";
  /** The imported (prefixed) tool names. */
  readonly toolNames: readonly string[];
  readonly error?: string;
}

export interface OmegaMcpTools {
  /** Every imported tool, ready for `runAgent({ spec, tools })` or a tool registry. */
  readonly tools: ToolDefinition[];
  /** One status per server, in config order. */
  readonly servers: readonly OmegaMcpServerStatus[];
  /** Stop every server this call started. */
  close(): Promise<void>;
}

/**
 * Start each enabled server and import its tools as `<name>_<tool>`, keeping `enabledTools` /
 * `disabledTools`. A server that fails to start or list its tools is reported `failed` and skipped; the
 * others still load. Call `close()` when the run is over.
 */
export async function connectOmegaMcpServers(
  servers: readonly OmegaMcpServerConfig[],
  options: ConnectOmegaMcpServersOptions = {}
): Promise<OmegaMcpTools> {
  const env = options.env ?? process.env;
  const tools: ToolDefinition[] = [];
  const statuses: OmegaMcpServerStatus[] = [];
  const clients: McpClient[] = [];
  for (const server of servers) {
    if (server.enabled === false) {
      statuses.push({ name: server.name, status: "disabled", toolNames: [] });
      continue;
    }
    let client: McpClient | undefined;
    try {
      const deferLoading = readServerDeferLoading(server.name, Object.hasOwn(server, "deferLoading") ? server.deferLoading : undefined);
      client = options.clientFactory?.(server) ?? defaultClient(server, env);
      const imported = await importMcpTools(client, {
        namePrefix: `${server.name}_`,
        source: server.name,
        trustedServer: server.trusted === true,
        ...(deferLoading !== undefined ? { deferLoading } : {})
      });
      const selected = imported.filter((tool) => isSelected(server, serverToolName(tool, server.name)));
      clients.push(client);
      tools.push(...selected);
      statuses.push({ name: server.name, status: "connected", toolNames: selected.map((tool) => tool.name) });
    } catch (error) { if (isMcpCredentialAdmissionError(error)) { for (const opened of [...clients, ...(client === undefined ? [] : [client])]) { try { await opened.close?.(); } catch { /* Preserve the admission refusal. */ } } throw error; }
      await client?.close?.().catch(() => undefined);
      statuses.push({ name: server.name, status: "failed", toolNames: [], error: error instanceof Error ? error.message : String(error) });
    }
  }
  return {
    tools,
    servers: statuses,
    async close() {
      await Promise.all(clients.map((client) => client.close?.().catch(() => undefined)));
    }
  };
}

/**
 * The tool's name as the server lists it, which is what `enabledTools` / `disabledTools` store (the imported
 * name replaces characters an Omega tool name cannot hold). Same rule as chat's bridge.
 */
function serverToolName(tool: ToolDefinition, serverName: string): string {
  const fromMeta = tool.annotations?.metadata?.["mcpName"];
  if (typeof fromMeta === "string" && fromMeta.length > 0) return fromMeta;
  const prefix = `${serverName.replace(/[^A-Za-z0-9_.-]/g, "_")}_`;
  return tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
}

function isSelected(server: OmegaMcpServerConfig, mcpName: string): boolean {
  if (server.enabledTools !== undefined && !server.enabledTools.includes(mcpName)) return false;
  return server.disabledTools === undefined || !server.disabledTools.includes(mcpName);
}

function defaultClient(server: OmegaMcpServerConfig, env: Env): McpClient {
  if (server.url !== undefined) {
    const token = server.authTokenEnv !== undefined ? env[server.authTokenEnv] : undefined;
    // Only "sse" and "auto" change the client: a file written before the field, or for another tool, may hold other values.
    const transport: unknown = Object.hasOwn(server, "transport") ? server.transport : undefined;
    return createMcpRemoteClient({
      url: server.url,
      ...(transport === "sse" || transport === "auto" ? { transport } : {}),
      ...(token ? { authToken: token } : {}),
      ...(server.headers !== undefined ? { headers: { ...server.headers } } : {})
    });
  }
  // An empty value is a placeholder the caller's environment fills; one still unset is left out.
  const granted = Object.fromEntries(
    Object.entries(server.env ?? {}).flatMap(([key, value]) => {
      const filled = value === "" ? env[key] : value;
      return filled !== undefined && filled !== "" ? [[key, filled]] : [];
    })
  );
  return new McpStdioClient({
    command: server.command ?? "",
    ...(server.args !== undefined ? { args: [...server.args] } : {}),
    ...(server.cwd !== undefined ? { cwd: server.cwd } : {}),
    ...(Object.keys(granted).length > 0 ? { env: granted } : {})
  });
}

// The identity is shared by Omega packages; marking an error makes loadMcpConfig fail the run closed.
const mcpCredentialAdmissionErrors = new WeakSet<object>();
const admissionApply = Reflect.apply;
const admissionAdd = WeakSet.prototype.add;
const admissionHas = WeakSet.prototype.has;

/** Mark only failures thrown at the held-credential admission boundary. */
export function markMcpCredentialAdmissionError(error: unknown): void {
  if (typeof error === "object" && error !== null) admissionApply(admissionAdd, mcpCredentialAdmissionErrors, [error]);
}

/** A lookalike, inherited getter or Proxy cannot copy a registered identity. */
export function isMcpCredentialAdmissionError(error: unknown): boolean {
  return typeof error === "object" && error !== null && admissionApply(admissionHas, mcpCredentialAdmissionErrors, [error]) === true;
}

// Declared last so the lines above keep their numbers (docs cite them).
import type { ToolRateLimitsOptions } from "./tool-rate-limits.js";

/**
 * The optional `rateLimits` field of one `mcpServers` entry in `<omega home>/config.json`: how many of the server's
 * tool calls may be in flight at once, and on which API key. {@link omegaMcpToolRateLimits} turns the entries into
 * the runtime's `toolRateLimits`. An entry without it adds no limit.
 */
export interface OmegaMcpServerRateLimits {
  /** The most calls in flight at once to this server. */
  readonly maxConcurrentCalls?: number;
  /**
   * The API key this server's calls spend: a name for it, never the key itself. When absent and
   * `apiKeyMaxConcurrentCalls` is set, the entry's `authTokenEnv` names it.
   */
  readonly apiKey?: string;
  /** The most calls in flight at once on `apiKey`, across every server that names it; the smallest value given wins. */
  readonly apiKeyMaxConcurrentCalls?: number;
}

export interface OmegaMcpServerConfig {
  /**
   * How many of this server's tool calls may be in flight at once, and on which API key. It does nothing by itself:
   * {@link loadOmegaMcpToolRateLimits} reads it from the file (`loadOmegaMcpServers` leaves it out) into the
   * runtime's `toolRateLimits`.
   */
  readonly rateLimits?: OmegaMcpServerRateLimits;
}

function rateLimitCount(server: string, field: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return value;
  throw new Error(`MCP server "${server}": rateLimits.${field} must be a positive whole number.`);
}

/**
 * The runtime's `toolRateLimits` for the `rateLimits` of these `mcpServers` entries (as the file holds them), or
 * `undefined` when no enabled entry sets any. A value that is not a positive whole number, or an `apiKey` that is
 * not a name, throws naming the server. Pass the result as `toolRateLimits`, adding `rateLimitRetries` or
 * `maxRetryDelayMs` to change how 429 answers are retried.
 */
export function omegaMcpToolRateLimits(entries: readonly unknown[]): ToolRateLimitsOptions | undefined {
  // Keyed by names from the file, so no key ever reaches Object.prototype; every field is read as the file's own.
  const perServer: Record<string, number> = Object.create(null);
  const perApiKey: Record<string, number> = Object.create(null);
  const serverApiKeys: Record<string, string> = Object.create(null);
  let any = false;
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object") continue;
    const e: Record<string, unknown> = Object.assign(Object.create(null), entry);
    if (typeof e.name !== "string" || e.enabled === false || e.rateLimits === undefined) continue;
    const limits = e.rateLimits;
    if (limits === null || typeof limits !== "object" || Array.isArray(limits)) throw new Error(`MCP server "${e.name}": rateLimits must be an object.`);
    const l: Record<string, unknown> = Object.assign(Object.create(null), limits);
    const maxCalls = rateLimitCount(e.name, "maxConcurrentCalls", l.maxConcurrentCalls);
    const keyCalls = rateLimitCount(e.name, "apiKeyMaxConcurrentCalls", l.apiKeyMaxConcurrentCalls);
    if (l.apiKey !== undefined && (typeof l.apiKey !== "string" || l.apiKey === "")) throw new Error(`MCP server "${e.name}": rateLimits.apiKey must be a name.`);
    const apiKey = typeof l.apiKey === "string" ? l.apiKey : keyCalls !== undefined && typeof e.authTokenEnv === "string" && e.authTokenEnv !== "" ? e.authTokenEnv : undefined;
    if (keyCalls !== undefined && apiKey === undefined) throw new Error(`MCP server "${e.name}": rateLimits.apiKeyMaxConcurrentCalls needs an apiKey name (or authTokenEnv).`);
    if (maxCalls !== undefined) { perServer[e.name] = Math.min(maxCalls, perServer[e.name] ?? maxCalls); any = true; }
    if (apiKey !== undefined) { serverApiKeys[e.name] = apiKey; any = true; }
    if (apiKey !== undefined && keyCalls !== undefined) perApiKey[apiKey] = Math.min(keyCalls, perApiKey[apiKey] ?? keyCalls);
  }
  return any ? { perServer, perApiKey, serverApiKeys } : undefined;
}

/**
 * Reads `<omega home>/config.json` (the file `omega mcp add` writes) and returns {@link omegaMcpToolRateLimits} of its
 * `mcpServers`. A missing file, or one with no `mcpServers` array, gives `undefined`; a file that is not JSON throws.
 */
export async function loadOmegaMcpToolRateLimits(
  options: { readonly env?: Env; readonly configPath?: string } = {}
): Promise<ToolRateLimitsOptions | undefined> {
  const file = options.configPath ?? omegaUserConfigPath(options.env ?? process.env);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON, so its MCP servers cannot be read.`);
  }
  const entries = raw !== null && typeof raw === "object" ? (raw as { mcpServers?: unknown }).mcpServers : undefined;
  return Array.isArray(entries) ? omegaMcpToolRateLimits(entries) : undefined;
}
