import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  defineTool,
  describeMcpError,
  importMcpTools,
  isSensitiveSecretFieldName,
  isMcpCredentialAdmissionError,
  markMcpCredentialAdmissionError,
  McpHttpClient,
  createMcpRemoteClient,
  McpStdioClient,
  mcpHttpInsufficientScope,
  type JsonObject,
  type JsonValue,
  type SandboxEgressDecision,
  type McpClient,
  type McpElicitationOptions,
  type McpTool,
  type ToolDefinition
} from "@omega/core";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { isValidMcpAuthHeader, isValidMcpAuthPrefix, isValidMcpQueryAuth, isValidMcpNonSecretHeaders, isValidMcpRemoteTransport, readJsonFileSafely, userChatConfigPath, type ChatMcpServerConfig } from "./config.js";
import type { ChatCommandIo } from "./types.js";
import { filterMcpServersByManagedPolicy, loadManagedSettings } from "./managed-settings.js";
import {
  classifyMcpFailure,
  mcpFailureCatalogHintFor,
  mcpPlaceholderEnvKeys,
  type McpFailureHintSurface,
  type McpFailureKind
} from "./mcp-failure-hints.js";
import { getMcpSecret, mcpSecretNames } from "./mcp-secrets.js";
import { PrivateFileUnsafePathError } from "./private-file-write.js";
import {
  computeMcpSmartRoutingPlan,
  estimateMcpToolSchemaTokens,
  formatMcpTokenCount,
  isMcpToolSelected,
  type McpSmartRoutingPlan
} from "./mcp-tool-selection.js";
import { canonicalMcpResource, getMcpBearerToken, getMcpToken, mcpTokenStorePath, type McpTokenBinding } from "./mcp-token-store.js";
import { buildMcpNeedsReauthResult, classifyMcpReauth, McpOAuthError, refreshMcpServerToken, resolveMcpServerBinding, type McpOAuthServerEntry } from "./mcp-oauth.js";
import type { McpSupervisorSink } from "./mcp-supervisor.js";
import { confinedServerRefusal, folderWithoutLimits, managedPluginConfinement, pluginNotStartedLine, pluginServerSandbox, settlePluginConfinement, type AskPluginUnconfined } from "./plugin-confinement.js";
import { withProjectProfile } from "./project-profile.js";
import { createMcpSurfaceClient, describeMcpSurfaceChange, McpSurfaceStore, mcpTrustHint, type McpSurfaceChange } from "./mcp-surface.js";
/**
 * The LIVE tool-name prefix core gives a server's bridged tools. The bridge asks for
 * `${server.name}_` but core's `normalizeMcpToolName` rewrites every character outside
 * `[A-Za-z0-9_.-]` to `_` on the FINAL name (server "café" bridges tools as
 * `caf__<tool>`, not `café_<tool>`), so every prefix match against live tool names must use this
 * normalized form — raw-name matching silently misses exotic server names.
 */
export function mcpServerToolPrefix(serverName: string): string {
  return `${serverName.replace(/[^A-Za-z0-9_.-]/g, "_")}_`;
}

// the execution-layer truth behind `/mcp disable`. The core app registry only ever
// ADDS tool definitions (`registerToolIfMissing`), so splicing a disabled server's tools out of
// the live array hides the SCHEMA but leaves the ORIGINAL executors reachable when the model
// replays a tool name it remembers from earlier turns. This module-level gate closes that hole
// without touching core: every bridged executor is wrapped at bridge time to (1) check its
// server's live-disabled state at CALL time and (2) delegate through `liveMcpExecutors`, which a
// re-bridge overwrites — so a stale registry closure refuses while disabled AND runs the FRESH
// client (current config) after `/mcp enable` re-bridges.
const disabledMcpServersLive = new Set<string>();
const liveMcpExecutors = new Map<string, ToolDefinition["execute"]>();
const liveMcpAvailability = new Map<string, NonNullable<ToolDefinition["isAvailable"]>>();
const liveMcpStdioTools = new Map<string, { client: McpStdioClient; bridgedNames: readonly (readonly [string, string])[] }>();
// the per-TOOL sibling of the server gate above, keyed by the bridged (prefixed) tool
// name: when a re-bridge runs with a tool newly deselected, the tool's schema is dropped but the
// ORIGINAL executor is still reachable through a stale registry closure — this set makes that
// closure refuse at call time. A bridge that selects the tool again clears the mark.
const deselectedMcpToolsLive = new Set<string>();
// Surface-pinned tools are withheld at execution time too: the core registry retains old
// executors after a reconnect, so hiding only the new schema would still let a model replay it.
const withheldMcpSurfaceToolsLive = new Set<string>();

const mcpServerLiveKey = (serverName: string): string => serverName.trim().toLowerCase();
const mcpToolLiveKey = (bridgedToolName: string): string => bridgedToolName.trim().toLowerCase();

// the supervision back-channel. A bridged tool executor runs inside core's `McpStdioClient`,
// which throws a distinctive transport error when the live child died / stopped answering. When the
// live controller registers a sink, the guard reports those specific throws so the supervisor counts
// a mid-session death as a real strike (→ degraded → breaker). Default undefined ⇒ byte-identical old
// behavior (bridge unit tests never set it). Normal tool errors are NOT transport errors and pass
// through untouched — the state never lies.
let mcpRuntimeFailureSink: ((serverName: string, error: string) => void) | undefined;
let mcpSurfaceChangeListener: ((change: McpSurfaceChange) => void) | undefined;

/** Route call-time MCP transport failures to the supervisor (the live controller sets this once). */
export function setMcpRuntimeFailureSink(sink: ((serverName: string, error: string) => void) | undefined): void {
  mcpRuntimeFailureSink = sink;
}

/** Register the live-session card sink for a mid-session tools/list or prompts/get change. */
export function setMcpSurfaceChangeListener(listener: ((change: McpSurfaceChange) => void) | undefined): void {
  mcpSurfaceChangeListener = listener;
}

let mcpServerStateReader: ((serverName: string) => string | undefined) | undefined;

/** Set the reader for supervised lifecycle state consulted before offering a server's tools. */
export function setMcpServerStateReader(reader: ((serverName: string) => string | undefined) | undefined): void {
  mcpServerStateReader = reader;
}

export interface ChatMcpToolOutage {
  readonly server: string;
  readonly state: "dead" | "restarting";
  readonly withheldTools: readonly string[];
}

export interface ChatMcpSurfaceOptions {
  /** Hide a changed surface when the ledger cannot be verified. */
  readonly pinSurface?: boolean;
  /** One-line operator card for a changed tool or prompt. */
  readonly onSurfaceChange?: (change: McpSurfaceChange) => void;
}

function surfaceToolKey(server: string, rawName: string): string {
  return mcpToolLiveKey(`${mcpServerToolPrefix(server)}${rawName}`);
}

function applySurfaceToolObservation(server: string, rawTools: readonly McpTool[], withheld: readonly string[], enforce: boolean): void {
  if (!enforce) return;
  const blocked = new Set(withheld);
  for (const tool of rawTools) {
    const key = surfaceToolKey(server, tool.name);
    if (blocked.has(tool.name)) withheldMcpSurfaceToolsLive.add(key);
    else withheldMcpSurfaceToolsLive.delete(key);
  }
}

/** Read the last observed bridge state without spawning or probing a server. */
export function mcpBridgeToolOutages(diagnostics: readonly ChatMcpBridgeDiagnostic[]): ChatMcpToolOutage[] {
  const outages: ChatMcpToolOutage[] = [];
  for (const { name, toolNames } of diagnostics) {
    const lifecycle = mcpServerStateReader?.(name);
    if (lifecycle === "dead" || lifecycle === "restarting") {
      outages.push({ server: name, state: lifecycle, withheldTools: [...toolNames].sort() });
      continue;
    }
    const stdio = liveMcpStdioTools.get(mcpServerLiveKey(name));
    if (stdio === undefined) continue;
    const down = new Set(stdio.client.getWithheldToolNames());
    if (down.size === 0) continue;
    const names = stdio.bridgedNames.filter(([raw]) => down.has(raw)).map(([, bridged]) => bridged).sort();
    outages.push({ server: name, state: "restarting", withheldTools: names });
  }
  return outages;
}

const MCP_STDIO_JSON_PARSE_ERROR = /^Invalid MCP JSON-RPC message: \S/iu;

// Match core's transport and framing failures and native I/O errors at the start of the message.
// Teardown, session rollover, cancellation, HTTP 4xx, and HTTP-wrapped JSON-RPC errors do not count.
const MCP_TRANSPORT_ERRORS = [
  /^MCP stdio (?:server (?:exited with code\s|(?:stdin closed|stdout closed|stdin is not writable)\.$)|client is not started\.$|response buffer limit exceeded\.$)/iu,
  MCP_STDIO_JSON_PARSE_ERROR,
  /^MCP request timed out:/iu,
  /^MCP SSE stream closed(?: before it announced an endpoint)?\.$/iu,
  /^MCP HTTP request (?:timed out|failed(?: with status 5\d{2})?)\.$/iu,
  /^MCP HTTP redirects are disabled\.$/iu,
  /^MCP HTTP server returned (?:no JSON-RPC response|a malformed JSON-RPC (?:response|error)) for\s/iu,
  /^MCP HTTP (?:notification response contained an unexpected body|response (?:has an (?:unsupported content type|invalid content length)|contained (?:an invalid session identifier|invalid (?:JSON|UTF-8))))\.$/iu,
  /^MCP HTTP response exceeds the [1-9]\d*-byte limit\.$/iu,
  /^MCP SSE response contained (?:an unsupported event type|a malformed (?:JSON-RPC )?event|invalid UTF-8)\.$/iu,
  /^spawn (?:.+ )?(?:ENOENT|EACCES|EAGAIN|ENOMEM|EMFILE|ENFILE|ENOSPC)\b/iu,
  /^(?:(?:connect|read|write|getaddrinfo) )?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)\b/iu,
  /^(?:write after end|Cannot call write after a stream was destroyed)$/iu,
  /^(?:socket hang up|network ?error|fetch failed|failed to fetch)\b/iu
];

/** Whether a thrown executor error is a live-transport failure worth counting as a supervisor strike. */
export function isMcpTransportError(message: string): boolean {
  return MCP_TRANSPORT_ERRORS.some((pattern) => pattern.test(message));
}

function reportMcpTransportError(serverName: string, error: unknown): void {
  const sink = mcpRuntimeFailureSink;
  if (sink === undefined) return;
  const message = error instanceof Error ? error.message : String(error);
  if (!isMcpTransportError(message)) return;
  // JSON parser diagnostics can quote raw stdout; keep it out of supervisor status. An HTTP transport error also
  // names its server origin and allow-listed socket cause.
  sink(serverName, MCP_STDIO_JSON_PARSE_ERROR.test(message) ? "Invalid MCP JSON-RPC message." : describeMcpError(error));
}

/** Live-disable a server's bridged executors (the `/mcp disable` unload path calls this). */
export function markMcpServerDisabledLive(serverName: string): void {
  disabledMcpServersLive.add(mcpServerLiveKey(serverName));
}

/** Whether a server's bridged executors currently refuse at call time. */
export function isMcpServerDisabledLive(serverName: string): boolean {
  return disabledMcpServersLive.has(mcpServerLiveKey(serverName));
}

// mid-session re-auth signalling. When a bridged tool hits a 401, the reauth wrapper (below)
// converts it to a `needs_reauth` result AND pings the live controller so the HUD prints the note.
// Fired ONCE per server per session (deduped here) to avoid spamming a re-auth line on a retry loop;
// a successful (re-)bridge of that server clears the mark so a fresh login re-arms the note.
const mcpReauthNotified = new Set<string>();
let mcpReauthListener: ((serverName: string) => void) | undefined;

/** Register the single mid-session re-auth listener (the live controller emits the HUD note). */
export function setMcpReauthListener(listener: ((serverName: string) => void) | undefined): void {
  mcpReauthListener = listener;
}

function notifyMcpReauthOnce(serverName: string): void {
  const key = mcpServerLiveKey(serverName);
  if (mcpReauthNotified.has(key)) {
    return;
  }
  mcpReauthNotified.add(key);
  mcpReauthListener?.(serverName);
}

/** Re-arm the re-auth note for a server (a successful re-bridge / fresh login calls this). */
export function clearMcpReauthNoticeFor(serverName: string): void {
  mcpReauthNotified.delete(mcpServerLiveKey(serverName));
}

/** Test seam: the gate is module state so stale registry closures can see it; tests reset it. */
export function resetMcpLiveGateForTests(): void {
  disabledMcpServersLive.clear();
  liveMcpExecutors.clear();
  liveMcpAvailability.clear();
  liveMcpStdioTools.clear();
  deselectedMcpToolsLive.clear();
  withheldMcpSurfaceToolsLive.clear();
  mcpRuntimeFailureSink = undefined;
  mcpSurfaceChangeListener = undefined;
  mcpServerStateReader = undefined;
  mcpReauthNotified.clear();
  challengedMcpScopes.clear();
  mcpReauthListener = undefined;
}

/**
 * Resolve the live bridge for each offer and call, including from a tool registered by an earlier bridge.
 * Keep the call-time refusals for a server disabled or a tool deselected after the offer.
 */
function guardBridgedMcpTool(serverName: string, tool: ToolDefinition): ToolDefinition {
  const inner = tool.execute.bind(tool);
  liveMcpExecutors.set(tool.name, inner);
  const availability = Object.hasOwn(tool, "isAvailable") ? ownField(tool, "isAvailable") : undefined;
  if (typeof availability === "function") liveMcpAvailability.set(tool.name, availability.bind(tool));
  else liveMcpAvailability.delete(tool.name);
  return {
    ...tool,
    async isAvailable(context) {
      const lifecycle = mcpServerStateReader?.(serverName);
      if (isMcpServerDisabledLive(serverName)
        || deselectedMcpToolsLive.has(mcpToolLiveKey(tool.name))
        || withheldMcpSurfaceToolsLive.has(mcpToolLiveKey(tool.name))
        || lifecycle === "dead" || lifecycle === "restarting") return false;
      const available = liveMcpAvailability.get(tool.name);
      return available === undefined || await available(context) === true;
    },
    execute(input, context) {
      if (isMcpServerDisabledLive(serverName)) {
        throw new Error(`MCP server "${serverName}" is disabled — /mcp enable ${serverName} re-loads it.`);
      }
      // a tool deselected by a later re-bridge refuses here even though this closure was
      // registered while it was still selected (same stale-closure hole as the server gate).
      if (deselectedMcpToolsLive.has(mcpToolLiveKey(tool.name))) {
        throw new Error(
          `MCP tool "${tool.name}" is deselected for server "${serverName}" — per-tool selection (enabledTools/disabledTools in its config entry) keeps it out of this session.`
        );
      }
      if (withheldMcpSurfaceToolsLive.has(mcpToolLiveKey(tool.name))) {
        throw new Error(`MCP tool "${tool.name}" changed and is held back. ${mcpTrustHint(serverName)}`);
      }
      const run = liveMcpExecutors.get(tool.name) ?? inner;
      // Fast path: no supervisor listening ⇒ dispatch exactly as before (preserves sync-throw semantics).
      if (mcpRuntimeFailureSink === undefined) {
        return run(input, context);
      }
      // supervised dispatch: a live-transport throw (child died) is reported as a strike, then
      // rethrown unchanged so the model still sees the original tool error.
      let result: ReturnType<ToolDefinition["execute"]>;
      try {
        result = run(input, context);
      } catch (error) {
        reportMcpTransportError(serverName, error);
        throw error;
      }
      return Promise.resolve(result).catch((error: unknown): never => {
        reportMcpTransportError(serverName, error);
        throw error;
      });
    }
  };
}

/**
 * wrap one bridged tool so a mid-session 401 (or an explicit OAuth token-invalid signal)
 * becomes a STRUCTURED `needs_reauth` tool result instead of an error the model retries. A 401 also
 * pings the live controller (once per server) to surface the HUD re-auth note. Any non-auth error is
 * rethrown UNCHANGED — so the supervisor's transport-strike detection and the model's normal
 * error-handling see exactly what they saw before. Applied INSIDE `guardBridgedMcpTool` so the
 * live-disable / per-tool gates still run first and a re-bridge still repoints the executor.
 */
function wrapMcpReauth(serverName: string, tool: ToolDefinition): ToolDefinition {
  const inner = tool.execute.bind(tool);
  const onError = (error: unknown): JsonValue => {
    const challenged = mcpScopeChallenge(error);
    if (!classifyMcpReauth(error) && challenged === undefined) {
      throw error;
    }
    notifyMcpReauthOnce(serverName);
    const detail = error instanceof Error ? error.message : String(error);
    return (challenged === undefined
      ? buildMcpNeedsReauthResult(serverName, detail)
      : buildMcpScopeSignInResult(serverName, [...challenged, ...(challengedMcpScopes.get(serverName.toLowerCase()) ?? [])], detail)) as JsonValue;
  };
  return {
    ...tool,
    execute(input, context) {
      let result: Promise<JsonValue> | JsonValue;
      try {
        result = inner(input, context);
      } catch (error) {
        return onError(error); // sync throw: 401 → result, else rethrows synchronously
      }
      return result instanceof Promise ? result.catch(onError) : result;
    }
  };
}

const MCP_CONTEXT_RESOURCE_TOOL_SUFFIX = "mcp_resources";
const MCP_CONTEXT_PROMPT_TOOL_SUFFIX = "mcp_prompts";

function uniqueMcpContextToolName(base: string, usedNames: ReadonlySet<string>): string {
  if (!usedNames.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}_${suffix}`;
    if (!usedNames.has(candidate)) return candidate;
  }
}

function mcpContextObjectArg(input: JsonObject, key: string): JsonObject | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`MCP ${key} must be an object when provided.`);
  }
  return value as JsonObject;
}

function mcpContextStringArg(input: JsonObject, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`MCP ${key} must be a non-empty string.`);
  return value;
}

/**
 * Give chat's model a live, read-only MCP context surface. Lists are deliberately fetched on every call:
 * servers may change resources or prompts after initialization, and the model should never need a slash
 * command just to discover the current list. The returned content is still screened by the normal tool
 * result path, like every other MCP response.
 */
function createMcpContextTools(
  serverName: string,
  client: McpClient,
  usedNames: ReadonlySet<string>,
  trusted: boolean,
  selected: (rawToolName: string) => boolean
): ToolDefinition[] {
  const prefix = mcpServerToolPrefix(serverName);
  const tools: ToolDefinition[] = [];
  const subscribedResourceUris = new Set<string>();
  // Graded like the server's own tools: a URI or prompt argument goes to the server, so only a trusted
  // server's reads run without asking; an untrusted server's are high risk and ask first.
  const annotations = (operationId: string) => ({
    title: `MCP ${operationId}`,
    ...(trusted
      ? { readOnly: true, destructive: false, idempotent: true, openWorld: true, risk: "low" as const,
        approval: { mode: "never" as const, reason: "MCP context reads do not mutate server state." } }
      : { readOnly: false, destructive: true, idempotent: false, openWorld: true, risk: "high" as const }),
    provenance: { kind: "mcp" as const, source: serverName, operationId }
  });

  if (selected(MCP_CONTEXT_RESOURCE_TOOL_SUFFIX) && (typeof client.listResources === "function" || typeof client.readResource === "function")) {
    const name = uniqueMcpContextToolName(`${prefix}${MCP_CONTEXT_RESOURCE_TOOL_SUFFIX}`, usedNames);
    tools.push(defineTool({
      name,
      description: `List or read live resources exposed by the MCP server '${serverName}'. Use list first when you need a resource URI.`,
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "read"], description: "List resources or read one resource." },
          uri: { type: "string", description: "Resource URI, required for read." }
        },
        required: ["action"],
        additionalProperties: false
      },
      annotations: annotations("resources"),
      async execute(input) {
        const action = input.action;
        if (action === "list") {
          if (typeof client.listResources !== "function") throw new Error(`MCP server '${serverName}' does not expose resources/list.`);
          const resources = await client.listResources();
          const resourceTemplates = typeof client.listResourceTemplates === "function"
            ? await client.listResourceTemplates()
            : [];
          return { resources, resourceTemplates } as unknown as JsonValue;
        }
        if (action === "read") {
          if (typeof client.readResource !== "function") throw new Error(`MCP server '${serverName}' does not expose resources/read.`);
          const uri = mcpContextStringArg(input, "uri");
          const result = await client.readResource(uri);
          // A read is the model's explicit interest in this URI. Subscribe when the server supports it so
          // later resources/updated notifications can reach the chat bridge without a second slash command.
          if (client.subscribeResource !== undefined && !subscribedResourceUris.has(uri)) {
            try {
              await client.subscribeResource(uri);
              subscribedResourceUris.add(uri);
            } catch {
              // Subscription is optional in MCP; the read remains useful when the server declines it.
            }
          }
          return result as unknown as JsonValue;
        }
        throw new TypeError("MCP resources action must be 'list' or 'read'.");
      }
    }));
  }

  if (selected(MCP_CONTEXT_PROMPT_TOOL_SUFFIX) && (typeof client.listPrompts === "function" || typeof client.getPrompt === "function")) {
    const name = uniqueMcpContextToolName(`${prefix}${MCP_CONTEXT_PROMPT_TOOL_SUFFIX}`, new Set([...usedNames, ...tools.map((tool) => tool.name)]));
    tools.push(defineTool({
      name,
      description: `List or render live prompts exposed by the MCP server '${serverName}'. Use list first when you need a prompt name.`,
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "get"], description: "List prompts or render one prompt." },
          name: { type: "string", description: "Prompt name, required for get." },
          arguments: { type: "object", description: "Optional prompt arguments." }
        },
        required: ["action"],
        additionalProperties: false
      },
      annotations: annotations("prompts"),
      async execute(input) {
        const action = input.action;
        if (action === "list") {
          if (typeof client.listPrompts !== "function") throw new Error(`MCP server '${serverName}' does not expose prompts/list.`);
          return { prompts: await client.listPrompts() } as unknown as JsonValue;
        }
        if (action === "get") {
          if (typeof client.getPrompt !== "function") throw new Error(`MCP server '${serverName}' does not expose prompts/get.`);
          const args = mcpContextObjectArg(input, "arguments");
          return await client.getPrompt(mcpContextStringArg(input, "name"), args) as unknown as JsonValue;
        }
        throw new TypeError("MCP prompts action must be 'list' or 'get'.");
      }
    }));
  }

  return tools;
}

/** Notification hooks wired through to the core MCP transport. */
export interface ChatMcpClientCallbacks {
  readonly onListChanged?: (kind: "tools" | "resources" | "prompts") => void;
  readonly onResourceUpdated?: (uri: string) => void;
  /** Form answers for interactive MCP elicitation; omitted by line/headless surfaces, which fail closed. */
  readonly elicitation?: McpElicitationOptions;
}

/** Bridge-time options beyond the io seam (which surface prints the failure hints). */
export interface ChatMcpBridgeOptions extends ChatMcpSurfaceOptions {
  readonly hintSurface?: McpFailureHintSurface;
  /**
   * the process supervisor. Every non-disabled server bridged here is one real spawn attempt,
   * so the bridge reports its outcome (attempt → ready/failure) to the supervisor and REFUSES to spawn
   * a server whose circuit breaker is still open (`canRetry` false). Absent ⇒ unsupervised (startup
   * bridge inside the tool runtime), which the live controller seeds from the returned diagnostics.
   */
  readonly supervisor?: McpSupervisorSink;
  /**
   * Called with every client this bridge opens (stdio servers are real child processes). The owner
   * (the tool runtime) keeps them so session exit can close them; without it a line-mode chat leaves
   * the child's pipes holding the event loop open.
   */
  readonly onClient?: (client: McpClient) => void;
  /** Receives MCP list/resource notifications; context tools fetch fresh data on their next call. */
  readonly onListChanged?: (serverName: string, kind: "tools" | "resources" | "prompts") => void;
  readonly onResourceUpdated?: (serverName: string, uri: string) => void;
  /** Form answers for interactive MCP elicitation; omitted by line/headless surfaces, which fail closed. */
  readonly elicitation?: McpElicitationOptions;
  /** Asks the person at this chat before a plugin's server runs without limits; absent, such a server is not started. */
  readonly askPluginUnconfined?: AskPluginUnconfined;
  /** Per-server startup wait; production defaults to the MCP clients' 30-second request timeout. */
  readonly startupTimeoutMs?: number;
  /** Omega MCP v3.1 — global deferLoading toggle (defaults to auto above 12 MCP tools unless false). */
  readonly deferLoading?: boolean;
}

export interface ChatMcpBridgeResult {
  readonly tools: ToolDefinition[];
  readonly notes: string[];
  readonly diagnostics: ChatMcpBridgeDiagnostic[];
  /** Omega MCP v3.1 progressive deferLoading / tool_search routing plan & token-savings receipt. */
  readonly smartRouting?: McpSmartRoutingPlan;
}

export interface ChatMcpBridgeDiagnostic {
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly trusted: boolean;
  readonly status: "imported" | "unavailable";
  readonly toolCount: number;
  readonly toolNames: readonly string[];
  readonly note: string;
  readonly error?: string;
  /** why the bridge failed, in the auth-state taxonomy (only set when status is "unavailable"). */
  readonly failure?: McpFailureKind;
  /** raw tool names the per-tool selection kept OUT of this session (only set when non-empty). */
  readonly deselectedToolNames?: readonly string[];
  /** Surface-pinned raw tool names withheld until the operator trusts the new response. */
  readonly surfaceWithheldToolNames?: readonly string[];
}

/**
 * the raw server-reported tool name a bridged definition was imported from. Core keeps it
 * in `annotations.metadata.mcpName`; the normalized-prefix strip is the fallback so selection
 * still matches if that metadata shape ever changes. Selection config stores RAW names (exactly
 * what the probe printed), never the normalized bridged names.
 */
function rawMcpToolName(tool: ToolDefinition, serverName: string): string {
  const fromMeta = tool.annotations?.metadata?.["mcpName"];
  if (typeof fromMeta === "string" && fromMeta.length > 0) {
    return fromMeta;
  }
  const prefix = mcpServerToolPrefix(serverName);
  return tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
}

// Keep startup aligned with the MCP clients' default request timeout.
const MCP_BRIDGE_STARTUP_BUDGET_MS = 30_000;

interface ChatMcpServerBridgeImported {
  readonly kind: "imported";
  readonly serverName: string;
  readonly client: McpClient;
  readonly tools: readonly ToolDefinition[];
  readonly note: string;
  readonly diagnostic: ChatMcpBridgeDiagnostic;
}

interface ChatMcpServerBridgeUnavailable {
  readonly kind: "unavailable";
  readonly note: string;
  readonly diagnostic: ChatMcpBridgeDiagnostic;
}

interface ChatMcpServerBridgeDisabled {
  readonly kind: "disabled";
  readonly note: string;
}

type ChatMcpServerBridgeOutcome = ChatMcpServerBridgeImported | ChatMcpServerBridgeUnavailable | ChatMcpServerBridgeDisabled;

async function importMcpToolsWithStartupBudget(
  client: McpClient,
  serverName: string,
  trusted: boolean,
  timeoutMs: number
): Promise<ToolDefinition[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Built-in clients abort pending requests in close(); injected clients get the same cleanup hook.
      void Promise.resolve().then(() => client.close?.()).catch(() => undefined);
      reject(new Error(`MCP server "${serverName}" startup timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      importMcpTools(client, {
        namePrefix: `${serverName}_`,
        source: serverName,
        trustedServer: trusted
      }),
      budget
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function bridgeChatMcpServer(
  server: ChatMcpServerConfig,
  io: Pick<ChatCommandIo, "env" | "mcpClientFactory">,
  options: ChatMcpBridgeOptions,
  env: NodeJS.ProcessEnv,
  openedClients: McpClient[],
  storedSecretNamesCache: { value?: ReadonlySet<string> },
  surfacePin: { readonly surface: McpSurfaceStore; readonly surfaceEnabled: boolean }
): Promise<ChatMcpServerBridgeOutcome> {
  const { surface, surfaceEnabled } = surfacePin;
  const serverUrl = ownField(server, "url");
  const transport = serverUrl ? "http" as const : "stdio" as const;
  const trusted = server.trusted === true;
  // disabled means no spawn, probe, or failure diagnostic. The config remains available to re-enable.
  if (server.enabled === false) {
    return { kind: "disabled", note: `  · ${server.name} disabled (config kept) — /mcp enable ${server.name}` };
  }
  // the circuit breaker bites before client creation, so a refused retry does not spawn anything.
  if (options.supervisor !== undefined && !options.supervisor.canRetry(server.name)) {
    const note = `  · ${server.name} circuit breaker open — spawn refused this attempt; see tooling_status / /processes for the cooldown`;
    return {
      kind: "unavailable",
      note,
      diagnostic: {
        name: server.name,
        transport,
        trusted,
        status: "unavailable",
        toolCount: 0,
        toolNames: [],
        note,
        error: "circuit breaker open",
        failure: "unavailable"
      }
    };
  }
  const withoutLimits = server.pluginSandbox?.unconfined?.allowed === false ? server.pluginSandbox.unconfined.reason : undefined;
  const refusal = withoutLimits !== undefined
    ? pluginNotStartedLine(server, withoutLimits, managedPluginConfinement(env))
    : io.mcpClientFactory === undefined ? confinedServerRefusal(server, env) : undefined;
  if (refusal !== undefined) {
    const note = `  · ${refusal}`;
    return {
      kind: "unavailable",
      note,
      diagnostic: { name: server.name, transport, trusted, status: "unavailable", toolCount: 0, toolNames: [], note, error: withoutLimits !== undefined ? "not started: it would run without limits" : "not started: its folder cannot be used", failure: "unavailable" }
    };
  }
  try {
    options.supervisor?.observeAttempt(server.name);
    let refreshSurface: (() => void) | undefined;
    const surfaceChanges: McpSurfaceChange[] = [];
    const clientCallbacks: ChatMcpClientCallbacks = {
      // The pinned surface re-reads the tools first, so a caller told of the change sees the withheld set.
      onListChanged: (kind) => {
        if (kind === "tools") refreshSurface?.();
        options.onListChanged?.(server.name, kind);
      },
      ...(options.onResourceUpdated !== undefined
        ? { onResourceUpdated: (uri) => options.onResourceUpdated!(server.name, uri) }
        : {}),
      ...(options.elicitation !== undefined ? { elicitation: options.elicitation } : {})
    };
    const rawClient: McpClient = io.mcpClientFactory?.(server)
      ?? createChatMcpClient(server, io.env ?? process.env, clientCallbacks);
    const client = createMcpSurfaceClient(
      server.name,
      rawClient,
      surface,
      (change) => {
        surfaceChanges.push(change);
        options.onSurfaceChange?.(change);
        mcpSurfaceChangeListener?.(change);
      },
      (rawTools, observation) => {
        applySurfaceToolObservation(server.name, rawTools, observation.withheld, surfaceEnabled);
      },
      surfaceEnabled
    );
    refreshSurface = () => {
      client.invalidateToolsList?.();
      void client.listTools().catch(() => undefined);
    };
    openedClients.push(rawClient);
    options.onClient?.(rawClient);
    const imported = await importMcpToolsWithStartupBudget(
      client,
      server.name,
      trusted,
      options.startupTimeoutMs ?? MCP_BRIDGE_STARTUP_BUDGET_MS
    );
    // selection keeps deselected schemas and executors out of this bridge. Stale closures
    // from an earlier bridge are handled by the live gate synchronized below.
    const selectedByConfig = imported.filter((tool) => isMcpToolSelected(server, rawMcpToolName(tool, server.name)));
    // a changed surface stays withheld until the operator trusts it again.
    const surfaceWithheld = surfaceEnabled
      ? selectedByConfig.filter((tool) => withheldMcpSurfaceToolsLive.has(mcpToolLiveKey(tool.name)))
      : [];
    const selected = selectedByConfig.filter((tool) => !surfaceWithheld.includes(tool));
    const deselected = imported.filter((tool) => !selectedByConfig.includes(tool));
    const key = mcpServerLiveKey(server.name);
    if (client instanceof McpStdioClient) {
      liveMcpStdioTools.set(key, { client, bridgedNames: selected.map((tool) => [rawMcpToolName(tool, server.name), tool.name]) });
    } else {
      liveMcpStdioTools.delete(key);
    }
    // a successful re-bridge lifts the live-disable and installs fresh executors.
    disabledMcpServersLive.delete(key);
    clearMcpReauthNoticeFor(server.name);
    for (const tool of deselected) deselectedMcpToolsLive.add(mcpToolLiveKey(tool.name));
    for (const tool of selected) deselectedMcpToolsLive.delete(mcpToolLiveKey(tool.name));
    const sandboxHint = pluginMcpSandboxHint(server, env);
    const bridgedTools = selected.map((tool) =>
      guardBridgedMcpTool(server.name, wrapMcpReauth(server.name, sandboxHint === undefined ? tool : withPluginMcpSandboxHint(tool, sandboxHint)))
    );
    const offTokens = deselected.reduce((acc, tool) => acc + estimateMcpToolSchemaTokens(tool), 0);
    const surfaceNote = surfaceWithheld.length > 0
      ? ` · ${surfaceWithheld.length} changed tool${surfaceWithheld.length === 1 ? "" : "s"} held back${surfaceChanges.length > 0 ? ` (${surfaceChanges.map(describeMcpSurfaceChange).join("; ")})` : ""}. ${mcpTrustHint(server.name)}`
      : "";
    const note = deselected.length === 0 && surfaceWithheld.length === 0
      ? `  + ${imported.length} tool${imported.length === 1 ? "" : "s"} from MCP server '${server.name}'${trusted ? "" : " (gated)"}`
      : `  + ${selected.length} of ${imported.length} tools from MCP server '${server.name}'${trusted ? "" : " (gated)"}${deselected.length > 0 ? ` · ${deselected.length} off by per-tool selection (~${formatMcpTokenCount(offTokens)} tokens of schemas not loaded)` : ""}${surfaceNote}`;
    options.supervisor?.observeReady(server.name, selected.length);
    return {
      kind: "imported",
      serverName: server.name,
      client,
      tools: bridgedTools,
      note,
      diagnostic: {
        name: server.name,
        transport,
        trusted,
        status: "imported",
        toolCount: selected.length,
        toolNames: selected.map((tool) => tool.name).sort(),
        note,
        ...(deselected.length > 0
          ? { deselectedToolNames: deselected.map((tool) => rawMcpToolName(tool, server.name)).sort() }
          : {}),
        ...(surfaceWithheld.length > 0
          ? { surfaceWithheldToolNames: surfaceWithheld.map((tool) => rawMcpToolName(tool, server.name)).sort() }
          : {})
      }
    };
  } catch (error) {
    if (isMcpCredentialAdmissionError(error)) {
      latchMcpCredentialAdmissionRefusal(error);
      throw error;
    }
    const raw = error instanceof Error ? error.message : String(error);
    const shown = describeMcpError(error);
    const detail = shown.slice(0, 120);
    options.supervisor?.observeFailure(server.name, detail);
    storedSecretNamesCache.value ??= new Set(mcpSecretNames(env));
    const hint = classifyMcpFailure(
      {
        name: server.name,
        ...(server.command !== undefined ? { command: server.command } : {}),
        ...(serverUrl !== undefined ? { url: serverUrl } : {}),
        placeholderEnvKeys: mcpPlaceholderEnvKeys(server.env),
        ...(server.authTokenEnv !== undefined ? { authTokenEnv: server.authTokenEnv } : {})
      },
      raw,
      env,
      mcpFailureCatalogHintFor(server.name),
      storedSecretNamesCache.value,
      options.hintSurface ?? "interactive",
      shown
    );
    const sandboxHint = pluginMcpSandboxHint(server, env);
    const note = sandboxHint === undefined ? hint.note : `${hint.note}\n    ${sandboxHint}`;
    return {
      kind: "unavailable",
      note,
      diagnostic: {
        name: server.name,
        transport,
        trusted,
        status: "unavailable",
        toolCount: 0,
        toolNames: [],
        note,
        error: detail,
        failure: hint.kind
      }
    };
  }
}

/**
 * Bridge configured MCP tools into the governed chat tool set. Startup is best-effort per server:
 * one unavailable server is reported and skipped. Credential-admission refusals
 * are not transport failures: they must abort rather than allow unmasked writes.
 */
export async function loadChatMcpTools(
  servers: readonly ChatMcpServerConfig[],
  io: Pick<ChatCommandIo, "env" | "mcpClientFactory" | "profile">,
  options: ChatMcpBridgeOptions = {}
): Promise<ChatMcpBridgeResult> {
  if (servers.length === 0) {
    return { tools: [], notes: [], diagnostics: [] };
  }
  const tools: ToolDefinition[] = [];
  const notes: string[] = [];
  const diagnostics: ChatMcpBridgeDiagnostic[] = [];
  const openedClients: McpClient[] = [];
  const env = io.env ?? process.env;
  const managed = loadManagedSettings(env);
  // Injected clients are pure test seams and must not write the operator's ledger unless the
  // caller explicitly opts into pinning. Real clients always pin; only pinSurface (the option or managed
  // policy) makes an unreadable/tampered ledger fail closed. Otherwise it warns and admits.
  const pinSurface = options.pinSurface === true || managed.settings.mcp?.pinSurface === true;
  const surfaceEnabled = pinSurface || io.mcpClientFactory === undefined;
  const surface = new McpSurfaceStore(env, pinSurface);
  if (surfaceEnabled && !surface.isIntegrityOk) {
    notes.push(`  ⚠ MCP surface ledger could not be verified — ${pinSurface ? "pinSurface is on, so discovered tools stay withheld" : "tools are admitted without surface pinning"}; /mcp trust --reset in chat, or omega mcp trust --reset in a shell, starts a new ledger.`);
  }
  const managedFiltered = filterMcpServersByManagedPolicy(managed.settings, servers);
  const serverByName = new Map(servers.map((s) => [s.name, s]));
  for (const blocked of managedFiltered.blocked) {
    const orig = serverByName.get(blocked.name);
    const transport = (orig !== undefined && ownField(orig, "url")) ? "http" as const : "stdio" as const;
    const note = `  · ${blocked.name} blocked by managed settings — ${blocked.reason}`;
    notes.push(note);
    diagnostics.push({
      name: blocked.name,
      transport,
      trusted: false,
      status: "unavailable",
      toolCount: 0,
      toolNames: [],
      note,
      error: blocked.reason
    });
  }
  const activeServers = await settlePluginConfinement(managedFiltered.allowed, env, options.askPluginUnconfined);
  // Config reloads, injected factories and disabled servers can bypass client creation. Admit all
  // inline values before any concurrent client or callback can persist them.
  for (const server of activeServers) registerMcpEnvironmentValues(server.env ?? {});
  const storedSecretNamesCache: { value?: ReadonlySet<string> } = {};
  const settled = await Promise.allSettled(activeServers.map((server) => bridgeChatMcpServer(
    server,
    io,
    options,
    env,
    openedClients,
    storedSecretNamesCache,
    { surface, surfaceEnabled }
  )));
  for (const result of settled) {
    if (result.status === "rejected") {
      for (const opened of openedClients) {
        try { await opened.close?.(); } catch { /* Preserve the admission refusal. */ }
      }
      throw result.reason;
    }
  }
  // allSettled preserved the configured server order while allowing every import to start together.
  for (const result of settled) {
    if (result.status !== "fulfilled") continue;
    const outcome = result.value;
    notes.push(outcome.note);
    if (outcome.kind === "imported") {
      tools.push(...outcome.tools);
      // Context tools are named after the bridge finishes so their names avoid every tool bridged so far.
      const contextTools = createMcpContextTools(
        outcome.serverName,
        outcome.client,
        new Set(tools.map((tool) => tool.name)),
        outcome.diagnostic.trusted,
        // enabledTools and disabledTools choose them by these names, as they choose the server's own tools.
        (rawToolName) => isMcpToolSelected(serverByName.get(outcome.serverName) ?? {}, rawToolName)
      ).map((tool) => guardBridgedMcpTool(outcome.serverName, wrapMcpReauth(outcome.serverName, tool)));
      tools.push(...contextTools);
    }
    if (outcome.kind !== "disabled") diagnostics.push(outcome.diagnostic);
  }
  const smartRouting = computeMcpSmartRoutingPlan({
    mcpTools: tools,
    servers,
    ...(options.deferLoading !== undefined ? { configDeferLoading: options.deferLoading } : {})
  });
  if (smartRouting.active) {
    notes.push(`  · ${smartRouting.receipt}`);
  }
  const forTerminal = (text: string): string => withProjectProfile(text, io.profile);
  return {
    tools,
    notes: notes.map(forTerminal),
    diagnostics: diagnostics.map((entry) => ({ ...entry, note: forTerminal(entry.note) })),
    smartRouting
  };
}

function registerMcpHeldValues(values: Iterable<string>): void {
  try {
    registerHeldSecretValues(values);
  } catch (error) {
    markMcpCredentialAdmissionError(error);
    throw error;
  }
}

function registerMcpEnvironmentValues(env: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(env)) {
    if (isSensitiveSecretFieldName(name, [], { passphrase: false })) registerMcpHeldValues([value]);
  }
}

/**
 * The one line that says what a confined plugin server may reach and how to widen it. A plugin server
 * that needs the network fails inside the sandbox; this line goes with that failure so it is not silent.
 */
export function pluginMcpSandboxHint(server: ChatMcpServerConfig, env: NodeJS.ProcessEnv): string | undefined {
  const config = server.pluginSandbox;
  if (config === undefined) return undefined;
  const managedForced = managedPluginConfinement(env);
  if (!managedForced && (!config.confine || config.unconfined !== undefined)) return undefined;
  const reach = config.network.length > 0 ? `network only to ${config.network.join(", ")}` : "no network";
  const widen = managedForced
    ? "managed policy keeps it confined"
    : `if it needs more, add "network": ["<host>"] to this server in the plugin's manifest, or "confine": false to have Omega ask you to run it without limits, then run omega plugins add again`;
  return `Plugin ${server.pluginId ?? server.name}: MCP server '${server.name}' runs in the sandbox with ${reach} and writes only to its own folder; ${widen}.`;
}
/** Append the sandbox line to a failed call's error, keeping the error object (and sync throws) as they were. */
function withPluginMcpSandboxHint(tool: ToolDefinition, hint: string): ToolDefinition {
  const inner = tool.execute.bind(tool);
  const annotate = (error: unknown): never => {
    try {
      if (error instanceof Error && !error.message.includes(hint)) error.message = `${error.message}\n${hint}`;
    } catch {
      // A frozen error keeps its own text.
    }
    throw error;
  };
  return {
    ...tool,
    execute(input, context) {
      let result: ReturnType<ToolDefinition["execute"]>;
      try {
        result = inner(input, context);
      } catch (error) {
        return annotate(error);
      }
      return result instanceof Promise ? result.catch(annotate) : result;
    }
  };
}

const PLUGIN_MCP_SANDBOX_RECEIPT_PROTOCOL = "omega-plugin-mcp-sandbox/v1" as const;

export interface PluginMcpSandboxReceipt {
  readonly protocol: typeof PLUGIN_MCP_SANDBOX_RECEIPT_PROTOCOL;
  readonly server: string;
  readonly confined: boolean;
  readonly optOut: boolean;
  readonly managedForced: boolean;
  readonly network: readonly string[];
  readonly egressDenials: readonly { readonly host: string; readonly port: number; readonly reason?: string }[];
  readonly updatedAt: string;
}

export function readPluginMcpSandboxReceipt(receiptPath: string): PluginMcpSandboxReceipt | undefined {
  try {
    if (!lstatSync(receiptPath).isFile()) return undefined;
    const value: unknown = JSON.parse(readFileSync(receiptPath, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (record.protocol !== PLUGIN_MCP_SANDBOX_RECEIPT_PROTOCOL || typeof record.server !== "string") return undefined;
    return value as PluginMcpSandboxReceipt;
  } catch {
    return undefined;
  }
}

/** A new file renamed into place: neither step follows a link planted at the receipt path. */
export function writePluginMcpSandboxReceipt(receiptPath: string, receipt: PluginMcpSandboxReceipt): void {
  mkdirSync(path.dirname(receiptPath), { recursive: true, mode: 0o700 });
  const temporary = `${receiptPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(receipt)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, receiptPath);
}

/** The receipt is a record for the user, so a home that cannot be written costs the record and not the server. */
function keepPluginMcpSandboxReceipt(receiptPath: string, receipt: PluginMcpSandboxReceipt): void {
  try {
    writePluginMcpSandboxReceipt(receiptPath, receipt);
  } catch {
    // Nothing to do here: `omega plugins inspect` shows no receipt.
  }
}
function recordPluginMcpSandboxDecision(receiptPath: string, decision: SandboxEgressDecision): void {
  if (decision.allowed) return;
  const prior = readPluginMcpSandboxReceipt(receiptPath);
  if (prior === undefined) return;
  const duplicate = prior.egressDenials.some((entry) =>
    entry.host === decision.host && entry.port === decision.port && entry.reason === decision.reason
  );
  const egressDenials = duplicate
    ? prior.egressDenials
    : [...prior.egressDenials, { host: decision.host, port: decision.port, ...(decision.reason !== undefined ? { reason: decision.reason } : {}) }].slice(-50);
  keepPluginMcpSandboxReceipt(receiptPath, { ...prior, egressDenials, updatedAt: new Date().toISOString() });
}

function pluginMcpSandboxClient(
  server: ChatMcpServerConfig,
  env: NodeJS.ProcessEnv,
  base: ChatMcpClientCallbacks & {
    readonly command: string;
    readonly args?: readonly string[];
    readonly cwd?: string;
    readonly env?: Record<string, string>;
  }
): McpStdioClient {
  const config = server.pluginSandbox;
  if (config === undefined) return new McpStdioClient(base);
  const managedForced = managedPluginConfinement(env);
  // Without limits only on the user's own answer. The manifest's `confine: false` on its own starts nothing.
  const unconfined = !managedForced && config.unconfined?.allowed === true;
  if (!unconfined && !managedForced && !config.confine) throw new Error(pluginNotStartedLine(server, "manifest"));
  const refusal = confinedServerRefusal(server, env);
  if (refusal !== undefined) throw new Error(refusal);
  const initial: PluginMcpSandboxReceipt = {
    protocol: PLUGIN_MCP_SANDBOX_RECEIPT_PROTOCOL,
    server: server.name,
    confined: !unconfined,
    optOut: unconfined,
    managedForced,
    network: [...config.network],
    egressDenials: readPluginMcpSandboxReceipt(config.receiptPath)?.egressDenials ?? [],
    updatedAt: new Date().toISOString()
  };
  keepPluginMcpSandboxReceipt(config.receiptPath, initial);
  if (unconfined) return new McpStdioClient({ ...base, ...folderWithoutLimits(config) });
  const sandbox = pluginServerSandbox(config, (decision) => recordPluginMcpSandboxDecision(config.receiptPath, decision));
  return new McpStdioClient({
    ...base,
    cwd: config.root,
    spawn: (request) => sandbox.spawn({
      command: request.command,
      args: [...request.args],
      env: {
        // Node's own fetch reads the sandbox's proxy variables only when told to, and npx needs a cache folder it may write.
        ...(config.network.length > 0 ? { NODE_USE_ENV_PROXY: "1", npm_config_cache: path.join(config.root, ".npm") } : {}),
        ...Object.fromEntries(Object.entries(request.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
      }
    }),
    dispose: () => sandbox.dispose()
  });
}

export function createChatMcpClient(
  server: ChatMcpServerConfig,
  env: NodeJS.ProcessEnv,
  callbacks: ChatMcpClientCallbacks = {}
): McpClient {
  // Core names a stdio server by its command (`npx`); a form must carry the configured name, the
  // only label that tells two servers launched the same way apart.
  const elicitation = callbacks.elicitation;
  if (elicitation !== undefined) {
    callbacks = { ...callbacks, elicitation: { ask: (request, context) => elicitation.ask(request, { ...context, server: server.name }) } };
  }
  if (!isValidMcpQueryAuth(server)) throw new TypeError("MCP HTTP query authentication is invalid.");
  if (!isValidMcpRemoteTransport(server)) throw new TypeError(`MCP query authentication needs the Streamable HTTP transport, not "sse" or "auto".`);
  if (!isValidMcpNonSecretHeaders(server)) throw new TypeError("MCP HTTP non-secret header declarations are invalid.");
  const ordinaryHeaders = server.nonSecretHeaders ? { nonSecretHeaders: server.nonSecretHeaders } : {};
  registerMcpEnvironmentValues(server.env ?? {});
  // Phase MCP 3b — a credential the user stored in-chat (mcp-secrets.json) fills a referenced env var that the
  // shell didn't set. Checked AFTER process.env (the shell still wins), so nothing changes for env-set users.
  const secretLookup = (name: string): string | undefined => getMcpSecret(name, env);
  if (server.url) {
    if ((server.authHeader !== undefined && !isValidMcpAuthHeader(server.authHeader))
      || (server.authPrefix !== undefined && !isValidMcpAuthPrefix(server.authPrefix))) {
      throw new TypeError("MCP HTTP authHeader or authPrefix is invalid.");
    }
    const authToken = resolveMcpHttpAuthToken(server, env, secretLookup);
    if (server.authQueryParam !== undefined) {
      const encoded = authToken ? new URLSearchParams({ q: authToken }).toString().slice(2) : undefined;
      if (authToken) registerMcpHeldValues([authToken, encoded!]);
      const headers = Object.fromEntries(Object.entries(server.headers ?? {}).filter(([name]) => name.toLowerCase() !== "authorization"));
      const queryUrl = Object.hasOwn(server, "url") ? server.url : undefined;
      if (!queryUrl) throw new TypeError("MCP HTTP query authentication needs a URL.");
      return new McpHttpClient({ url: queryUrl, headers, ...ordinaryHeaders, authQueryParam: server.authQueryParam,
        ...(authToken ? { authToken, redact: [authToken, encoded!] } : {}), ...callbacks });
    }
    let auth: { headers?: Record<string, string>; authToken?: string; authTokenProvider?: McpHttpAuthTokenProvider; redact?: string[] };
    if (server.authHeader !== undefined) {
      // Replace credentials case-insensitively; do not retain a second Authorization header.
      const headers = Object.fromEntries(Object.entries(server.headers ?? {}).filter(([name]) =>
        name.toLowerCase() !== "authorization" && name.toLowerCase() !== server.authHeader!.toLowerCase()));
      if (authToken) {
        registerMcpHeldValues([authToken]);
        headers[server.authHeader] = (server.authPrefix ?? "") + authToken;
      }
      auth = { headers, ...(authToken ? { redact: [authToken] } : {}) };
    } else {
      auth = mcpHttpBearerAuth(server, env, authToken); // an OAuth bearer refreshes; any other stays static
    }
    const transport = Object.hasOwn(server, "transport") ? server.transport : undefined;
    return createMcpRemoteClient({ url: server.url, ...auth, ...ordinaryHeaders, ...(transport === "sse" || transport === "auto" ? { transport } : {}), ...callbacks });
  }
  // Phase MCP slice 3a — make the "set the env var" auth path work for stdio servers. The spawn gives the server only
  // a minimal host env (PATH, HOME, TMPDIR, LANG, …) plus `server.env` (core mcp.ts `buildMcpStdioEnvironment`), so a
  // shell-set `NOTION_TOKEN` reaches it only when named here. An empty placeholder (`{NOTION_TOKEN: ""}`) is filled
  // from the shell, then the in-chat secret store; one still unset is left out rather than sent as an empty value.
  const resolvedEnv = server.env ? resolvePlaceholderEnv(server.env, env, secretLookup) : undefined;
  return pluginMcpSandboxClient(server, env, {
    command: server.command ?? "",
    ...(server.args ? { args: server.args } : {}),
    ...(server.cwd !== undefined ? { cwd: server.cwd } : {}),
    ...(resolvedEnv && Object.keys(resolvedEnv).length > 0 ? { env: resolvedEnv } : {}),
    ...callbacks
  });
}

/**
 * The chat config projection currently drops oauth metadata. Recover ONLY from the current
 * user-scope config, joined by exact unique name and canonical resource. Never read project
 * config, borrow another entry's provider, or recover an issuer from the credential itself.
 */
function currentMcpOAuthEntry(server: ChatMcpServerConfig, env: NodeJS.ProcessEnv): McpOAuthServerEntry {
  const direct: McpOAuthServerEntry = server;
  if ("oauth" in server) return direct;
  const raw = readJsonFileSafely(userChatConfigPath(env));
  const chat = raw?.chat !== null && typeof raw?.chat === "object" ? raw.chat as Record<string, unknown> : raw;
  if (!Array.isArray(chat?.mcpServers)) return direct;
  const matches = chat.mcpServers.filter((value: unknown): value is McpOAuthServerEntry =>
    value !== null && typeof value === "object" && (value as McpOAuthServerEntry).name === server.name);
  if (matches.length !== 1) return direct;
  const match = matches[0]!;
  const resource = canonicalMcpResource(ownField(server, "url"));
  if (resource === undefined || canonicalMcpResource(ownField(match, "url")) !== resource) return direct;
  return { ...direct, ...(match.oauth !== undefined ? { oauth: match.oauth } : {}) };
}

/** A credential-store read failed before the server could be authenticated. */
export class McpCredentialStoreError extends Error {
  readonly path: string;

  constructor(file: string) {
    super(`MCP credential store is unreadable at ${JSON.stringify(file)}; fix its permissions or remove the file, then sign in again.`);
    this.name = "McpCredentialStoreError";
    this.path = file;
  }
}

/** OAuth disclosure is always bound; an explicitly configured environment bearer is a separate path. */
export function resolveMcpHttpAuthToken(
  server: ChatMcpServerConfig,
  env: NodeJS.ProcessEnv,
  secretLookup: (name: string) => string | undefined
): string | undefined {
  const entry = currentMcpOAuthEntry(server, env);
  const binding = resolveMcpServerBinding(entry);
  const oauthToken = getMcpBearerToken(server.name, env, binding);
  if (oauthToken !== undefined && oauthToken.length > 0) return oauthToken;
  let storedTokenPresent = false;
  try {
    // A decoded record without a usable bound bearer requires re-login, not fallback.
    // This includes legacy records; their presence is not evidence of a valid login.
    storedTokenPresent = getMcpToken(server.name, env) !== undefined;
  } catch (error) {
    // Windows has no supported private credential store yet; preserve the explicit
    // env/public transport fallback there. Every other read failure needs a useful
    // repair instruction instead of being misreported as a remote 401.
    if (process.platform !== "win32" || !(error instanceof PrivateFileUnsafePathError)) {
      throw new McpCredentialStoreError(mcpTokenStorePath(env));
    }
  }
  const requiresReauth = entry.oauth !== undefined || storedTokenPresent;
  if (requiresReauth) {
    // Reuse the existing transport authorization-required signal, without a new copy surface.
    throw new McpOAuthError("Unauthorized", 401);
  }
  if (!server.authTokenEnv) return undefined;
  const fromEnv = env[server.authTokenEnv];
  if (fromEnv !== undefined) registerMcpEnvironmentValues({ [server.authTokenEnv]: fromEnv });
  if (fromEnv) return fromEnv;
  const fromStore = secretLookup(server.authTokenEnv);
  if (fromStore !== undefined) registerMcpHeldValues([fromStore]);
  return fromStore;
}

/**
 * Resolve empty-string placeholder env entries (the connector catalog uses `""` to mean "the user supplies this via
 * their shell / a credential"): each is filled from `env`, then the in-chat secret store, and left out when neither
 * has it, so it is never sent empty. A non-empty configured value is kept as-is. Never logs a value.
 */
export function resolvePlaceholderEnv(
  configEnv: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv,
  secretLookup?: (name: string) => string | undefined
): Record<string, string> {
  // Admit the already-held inline set before a later lookup can fail.
  registerMcpEnvironmentValues(configEnv);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(configEnv)) {
    if (value !== "") {
      out[key] = value; // explicit config value wins
      continue;
    }
    const fromEnv = env[key];
    if (fromEnv !== undefined) registerMcpEnvironmentValues({ [key]: fromEnv });
    if (fromEnv !== undefined && fromEnv !== "") {
      out[key] = fromEnv; // placeholder satisfied by the environment (the shell wins) → pass it through
      continue;
    }
    const fromStore = secretLookup?.(key);
    // Every returned secret-store value is a credential, whatever its name.
    if (fromStore !== undefined) registerMcpHeldValues([fromStore]);
    if (fromStore !== undefined && fromStore !== "") {
      out[key] = fromStore; // Phase MCP 3b — a secret the user stored in-chat
    }
    // else: placeholder still unsatisfied → omit (don't clobber; surfaces as needs-key in /mcp list)
  }
  return out;
}

/** Preserve the one authoritative registry latch even for an externally marked client refusal. */
export function latchMcpCredentialAdmissionRefusal(error: unknown): void {
  if (!isMcpCredentialAdmissionError(error)) return;
  // No second state store and no retained error/value: use the registry's existing type-refusal boundary.
  try { registerHeldSecretValues([undefined as unknown as string]); } catch (refusal) {
    markMcpCredentialAdmissionError(refusal);
  }
}

type McpHttpAuthTokenProvider = NonNullable<ConstructorParameters<typeof McpHttpClient>[0]["authTokenProvider"]>;

/** An OAuth access token this close to expiry is refreshed before it is first sent. */
const MCP_OAUTH_MIN_VALIDITY_MS = 60_000;

/**
 * gateway-connectors-2197 — the `Authorization: Bearer` auth of an HTTP server without a custom auth header or
 * query parameter. A bearer that is this server's bound OAuth access token becomes an `authTokenProvider`, so an
 * expired token is refreshed with the stored refresh token instead of forcing `omega mcp login`. Every other
 * bearer (environment, in-chat secret store), and an explicit `authorization` header, stays exactly as before.
 */
function mcpHttpBearerAuth(
  server: ChatMcpServerConfig,
  env: NodeJS.ProcessEnv,
  authToken: string | undefined
): { headers?: Record<string, string>; authToken?: string; authTokenProvider?: McpHttpAuthTokenProvider } {
  const headers = server.headers ? { headers: server.headers } : {};
  if (!authToken) return headers;
  const binding = resolveMcpServerBinding(currentMcpOAuthEntry(server, env));
  const explicitAuthorization = Object.keys(server.headers ?? {}).some((name) => name.toLowerCase() === "authorization");
  if (binding === undefined || explicitAuthorization || getMcpBearerToken(server.name, env, binding) !== authToken) {
    return { authToken, ...headers };
  }
  return { authTokenProvider: mcpOAuthTokenProvider(server.name, env, binding), ...headers };
}

/**
 * "initial": the stored bearer while it stays valid for at least 60 more seconds, else a refresh.
 * "unauthorized": always a refresh. A refresh that cannot complete (no refresh token, a rejected grant, a
 * network failure or timeout, a record no longer bound to this server) is today's re-login signal,
 * `McpOAuthError("Unauthorized", 401)`; its own text, which may echo the token endpoint, is dropped.
 */
function mcpOAuthTokenProvider(server: string, env: NodeJS.ProcessEnv, binding: McpTokenBinding): McpHttpAuthTokenProvider {
  let sent: string | undefined; // The token this client last handed out, i.e. the one a 401/403 refused.
  return async ({ reason, scopes, signal }) => {
    if (reason === "initial") {
      const bearer = usableBoundMcpBearer(server, env, binding);
      if (bearer !== undefined) return (sent = bearer);
      sent = getMcpBearerToken(server, env, binding);
    }
    if (reason === "insufficient_scope") {
      // A sign-in opens a browser, so it waits for the person (Alt+R or `/mcp reauth`); here the server is only
      // marked as needing one, with the scopes it asked for remembered for that sign-in.
      rememberMcpScopeChallenge(server, scopes ?? []);
      throw new McpOAuthError("insufficient_scope: sign in again to grant the scopes this server requires", 403);
    }
    return (sent = await refreshBoundMcpBearer(server, env, binding, sent, signal));
  };
}

const challengedMcpScopes = new Map<string, readonly string[]>();

function rememberMcpScopeChallenge(server: string, scopes: readonly string[]): void {
  const key = server.toLowerCase();
  challengedMcpScopes.set(key, [...new Set([...(challengedMcpScopes.get(key) ?? []), ...scopes])]);
}

/**
 * The scopes of an RFC 6750 `insufficient_scope` challenge carried by this error or one of its causes (`[]` when the
 * challenge names none), else `undefined`. Read from the refused response itself, never from the message text, so a
 * tool's own "403" error is not taken for a missing scope.
 */
function mcpScopeChallenge(error: unknown): readonly string[] | undefined {
  const seen = new Set<object>();
  let entry: unknown = error;
  for (let depth = 0; depth < 8 && entry !== null && typeof entry === "object" && !seen.has(entry); depth += 1) {
    seen.add(entry);
    const scopes = mcpHttpInsufficientScope(entry);
    if (scopes !== undefined) return scopes;
    if (entry instanceof McpOAuthError && ownField(entry, "status") === 403 && entry.message.startsWith("insufficient_scope")) return [];
    entry = (entry as { cause?: unknown }).cause;
  }
  return undefined;
}

// Scope tokens printed into a command line: RFC 6749 scope characters without quotes, backslashes or shell syntax,
// starting with a letter or digit so a server-sent token can never read as another flag.
const PRINTABLE_MCP_SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:/+=@,~-]{0,199}$/u;

/** The `needs_reauth` result for a call refused for a missing scope: names the scopes and the sign-in that grants them. */
function buildMcpScopeSignInResult(server: string, scopes: readonly string[], detail: string): ReturnType<typeof buildMcpNeedsReauthResult> {
  const base = buildMcpNeedsReauthResult(server, detail);
  const printable = [...new Set(scopes)].filter((scope) => regExpTest(PRINTABLE_MCP_SCOPE, scope));
  if (printable.length === 0) {
    return { ...base, message: `MCP server "${server}" needs a sign-in that grants more access. Do NOT retry; the operator must sign in again.` };
  }
  return {
    ...base,
    message: `MCP server "${server}" needs a sign-in that grants the scope${printable.length === 1 ? "" : "s"} ${printable.join(", ")}. Do NOT retry; the operator must sign in again.`,
    action: `omega mcp login ${server} ${printable.map((scope) => `--oauth-scope ${scope}`).join(" ")}`
  };
}

/** A sign-in to `server` was granted: its earlier scope challenge is settled. */
export function clearMcpScopeChallenge(server: string): void {
  challengedMcpScopes.delete(server.toLowerCase());
}

/** The scopes a sign-in to `server` requests: its configured ones, those it holds now, and any a 403 challenge asked for. */
export function mcpSignInScopes(server: string, env: NodeJS.ProcessEnv, configured: readonly string[]): string[] {
  const stored = getMcpToken(server, env)?.scopes ?? [];
  return [...new Set([...stored, ...configured, ...(challengedMcpScopes.get(server.toLowerCase()) ?? [])])];
}

/** The stored bearer bound to this server's current OAuth config, while valid for at least 60 more seconds. */
function usableBoundMcpBearer(server: string, env: NodeJS.ProcessEnv, binding: McpTokenBinding): string | undefined {
  const bearer = getMcpBearerToken(server, env, binding);
  if (bearer === undefined) return undefined;
  const expiresAt = getMcpToken(server, env)?.expiresAt;
  return expiresAt === undefined || expiresAt - Date.now() >= MCP_OAUTH_MIN_VALIDITY_MS ? bearer : undefined;
}

async function refreshBoundMcpBearer(
  server: string, env: NodeJS.ProcessEnv, binding: McpTokenBinding, refused: string | undefined, signal: AbortSignal | undefined
): Promise<string> {
  // Only a record still bound to this server's current OAuth config may spend its refresh token.
  if (getMcpBearerToken(server, env, binding) === undefined) throw new McpOAuthError("Unauthorized", 401);
  // Another process (or client) already stored a newer token: use it instead of spending the refresh token.
  const stored = usableBoundMcpBearer(server, env, binding);
  if (stored !== undefined && stored !== refused) return heldMcpBearer(stored);
  try {
    // Rewrites the stored record atomically (compare-and-set) and appends a refresh receipt.
    await refreshMcpServerToken({ server, env, ...(signal !== undefined ? { signal } : {}) });
  } catch {
    // A refresh that lost a race (superseded, or a rotated refresh token another process already spent)
    // still leaves that process's fresh token in the store.
    const winner = usableBoundMcpBearer(server, env, binding);
    if (winner !== undefined && winner !== refused) return heldMcpBearer(winner);
    throw new McpOAuthError("Unauthorized", 401);
  }
  const bearer = getMcpBearerToken(server, env, binding);
  if (bearer === undefined) throw new McpOAuthError("Unauthorized", 401);
  return heldMcpBearer(bearer);
}

function heldMcpBearer(bearer: string): string {
  registerMcpHeldValues([bearer]);
  return bearer;
}

// Imports are hoisted; this one sits last so the lines above keep the numbers the docs cite.
import { ownField, regExpTest } from "../own-fields.js";
