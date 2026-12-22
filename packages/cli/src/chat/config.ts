import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isSensitiveSecretFieldName, markMcpCredentialAdmissionError } from "@omega/core";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { chatProviderBackendId } from "./provider-catalog.js";
import { connectHomeDir } from "../connect/store.js";
import { applyConfigMigrations } from "./config-migrations.js";
import { appendConfigHistory, recordConfigWrite } from "./config-forensics.js";
import { ensurePrivateOmegaDir } from "./omega-dir.js";
import { ensureOmegaDirGitignoreFor } from "./omega-dir-gitignore.js";
export { ensurePrivateOmegaDir };
import { getProfile, profileHome, resolveActiveProfileName, type ProfileBudget } from "./profiles.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { sanitizeExternalTerminalText, stringifyTerminalSafeJson } from "./terminal-text-sanitizer.js";

export interface ChatMcpServerConfig {
  readonly name: string;
  readonly command?: string;
  readonly args?: readonly string[];
  /** Working directory for a local stdio server; absent means Omega's current directory. */
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly url?: string;
  /**
   * How to reach `url`: `"http"` (Streamable HTTP, the default), `"sse"` (the HTTP+SSE transport) or `"auto"` (HTTP with
   * the SSE fallback). A command server ignores it, so an imported server's `"stdio"` mirror passes through.
   */
  readonly transport?: "stdio" | "http" | "sse" | "auto";
  readonly authTokenEnv?: string;
  readonly authHeader?: string;
  readonly authPrefix?: string;
  /** Inject authTokenEnv into this URL query parameter at request time, never into saved URLs. */
  readonly authQueryParam?: string;
  readonly headers?: Record<string, string>;
  /** Explicit ordinary routing headers; unspecified custom headers retain credential masking. */
  readonly nonSecretHeaders?: readonly string[];
  readonly trusted?: boolean;
  /** W1-08 — when false, the chat bridge skips this server at startup (config kept; `/mcp enable <name>` re-loads it). */
  readonly enabled?: boolean;
  /** W2-07 — per-tool allowlist: when present, ONLY these raw server-reported tool names bridge. */
  readonly enabledTools?: readonly string[];
  /** Plugin identifier when this MCP server was contributed by an installed `omega plugins` package. */
  readonly pluginId?: string;
  /** W2-07 — per-tool blocklist: these raw tool names never bridge (wins over `enabledTools`). */
  readonly disabledTools?: readonly string[];
  /** Omega MCP v3.1 — false keeps this server's tools eagerly loaded even when smart deferLoading triggers (>12 MCP tools). */
  readonly deferLoading?: boolean | readonly string[];
}

export type ChatVerifyMode = "off" | "fast" | "deep";

export interface ChatTrajectDbConfig {
  /** Optional explicit TrajectDB HTTP endpoint (e.g. http://127.0.0.1:8090). */
  readonly url?: string;
  /** When not false, performs a fast 300ms loopback probe to http://127.0.0.1:8090/health. */
  readonly autoDetect?: boolean;
  /** Enable pre-turn closed-loop trajectory recall (default: true). */
  readonly recall?: boolean;
  /** Override local JSONL fallback file path. */
  readonly storePath?: string;
}

export interface ChatSetupConfig {
  readonly completedAt?: string;
  readonly projectId?: string;
  readonly projectInstructions?: string;
  readonly commands?: {
    readonly build?: string;
    readonly test?: string;
    readonly lint?: string;
  };
  readonly mcpPolicy?: string;
  readonly subagentPolicy?: string;
  readonly realtimePolicy?: string;
  readonly notificationPolicy?: string;
  readonly smokePreference?: string;
  readonly sandboxRoots?: readonly string[];
  readonly verification?: readonly string[];
  /** Shell commands run as acceptance gates after implementation turns in deep verification. */
  readonly verificationCommands?: readonly string[];
}

export interface ChatTerminalPreferencesConfig {
  readonly title?: string;
  readonly theme?: "auto" | "plain" | "color";
  readonly statusline?: boolean;
  readonly keymap?: "default" | "vim";
  readonly vimMode?: boolean;
}

/** Where `omega chat --worktree` creates named checkouts. */
export interface ChatWorktreeConfig {
  /** A path relative to the repository, or an absolute path on another drive. */
  readonly root?: string;
  /** Directories within which `root` may be created. */
  readonly allowedRoots?: readonly string[];
}

/** Which sites the interactive chat's browser may reach; see `browser-origin-policy.ts`. */
export interface ChatBrowserConfig {
  /** Exact http(s) origins the browser is limited to. Absent: any http(s) origin, private and loopback hosts included. */
  readonly allowedOrigins?: readonly string[];
  /** Exact http(s) origins and `*.host` patterns the browser may not reach, even when allowed. */
  readonly deniedOrigins?: readonly string[];
  /** Refuse every request whose host is an IP literal. */
  readonly blockIpLiterals?: boolean;
}

/** Gateway-specific chat configuration (`~/.omega/config.json` `chat.gateway` or `.omega/chat.config.json` `gateway`). */
export interface ChatGatewayConfig {
  /** Context window size in tokens for models served behind `--backend gateway`. */
  readonly contextWindow?: number;
}

export interface ChatConfig {
  readonly model?: string;
  readonly backend?: string;
  readonly maxRetries?: number;
  /** First streamed model byte deadline in milliseconds; 0 disables it. */
  readonly firstByteTimeoutMs?: number;
  /** Stream silence deadline in milliseconds; 0 disables it. */
  readonly streamIdleTimeoutMs?: number;
  readonly plain?: boolean;
  readonly learning?: boolean; /** false keeps the project memory blocks out of each turn (`--no-memory-blocks`). */ readonly memoryBlocks?: boolean; /** "off" turns off the verify gate of a one-shot run (`--verify-gate off`, chat/headless-verify-gate.ts). */ readonly verifyGate?: "on" | "off";
  /** OMEGA-VERIFY-TREE mode ("off" | "fast" | "deep"); defaults to "fast" for file-mutating turns. */
  readonly verifyMode?: ChatVerifyMode;
  /** Omega MCP v3.1 smart tool routing (auto-defers >12 MCP tools behind tool_search unless false). */
  readonly mcpDeferLoading?: boolean;
  /** Native TrajectDB closed-loop recording & recall configuration. */
  readonly trajectdb?: ChatTrajectDbConfig;
  /** Default local telemetry/diagnostics & update checks (true when omitted). */
  readonly telemetry?: boolean;
  /** Default reasoning/thinking effort ("off" | "low" | "medium" | "high" | "xhigh"). */
  readonly thinking?: "off" | "low" | "medium" | "high" | "xhigh";
  /** Default permission mode ("default" | "auto-edit" | "plan" | "full-access"). */
  readonly permissionMode?: "default" | "auto-edit" | "plan" | "full-access";
  /** Default automatic multi-agent society delegation. */
  readonly societyAuto?: boolean;
  readonly preactionDeny?: boolean;
  readonly tokenBudget?: number;
  readonly costBudgetUsd?: number;
  readonly terminalPreferences?: ChatTerminalPreferencesConfig;
  readonly worktree?: ChatWorktreeConfig;
  readonly setup?: ChatSetupConfig;
  readonly mcpServers?: readonly ChatMcpServerConfig[];
  readonly browser?: ChatBrowserConfig;
  readonly gateway?: ChatGatewayConfig;
  readonly instructions?: {
    readonly maxFileChars?: number;
    readonly maxTotalChars?: number;
  };
}

export type ChatConfigDiagnosticCode =
  | "invalid-json"
  | "invalid-shape"
  | "unknown-key"
  | "invalid-value"
  | "safety-floor"
  | "trust-withheld";

/**
 * The project config's `setup` fields, every one of which applies only in a trusted directory
 * (`directoryTrustAllowsRelaxations`): `projectInstructions` is folded into the system prompt and shown by
 * `/instructions`, `sandboxRoots` widens the sandbox's read roots, `commands` are the build, test and lint commands
 * setup checks name, and the rest change what the session does too: `completedAt` decides whether the setup wizard
 * opens, `smokePreference` and `verification` which setup checks run, `projectId` and the policy labels what setup and
 * status report. `verificationCommands` is trust-gated because it executes project-provided shell commands as acceptance
 * gates. Outside a trusted directory the user's own values (`~/.omega/config.json`) apply.
 */
export const TRUST_GATED_PROJECT_SETUP_FIELDS = [
  "completedAt", "projectId", "projectInstructions", "commands", "mcpPolicy", "subagentPolicy", "realtimePolicy",
  "notificationPolicy", "smokePreference", "sandboxRoots", "verification", "verificationCommands"
] as const;
export type ChatConfigDiagnosticSource = "user" | "project";

export interface ChatConfigDiagnostic {
  readonly code: ChatConfigDiagnosticCode;
  readonly source: ChatConfigDiagnosticSource;
  readonly message: string;
  readonly file?: string;
  readonly path?: string;
}

export interface ChatConfigLoadResult {
  readonly config: ChatConfig;
  readonly diagnostics: readonly ChatConfigDiagnostic[];
}

type MutableChatConfig = {
  -readonly [Key in keyof ChatConfig]: ChatConfig[Key];
};

export function readJsonFileSafely(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function readJsonFileWithDiagnostics(
  file: string,
  source: ChatConfigDiagnosticSource
): { readonly raw: Record<string, unknown> | undefined; readonly diagnostics: readonly ChatConfigDiagnostic[] } {
  if (!existsSync(file)) {
    return { raw: undefined, diagnostics: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { raw: parsed as Record<string, unknown>, diagnostics: [] };
    }
    return {
      raw: undefined,
      diagnostics: [{
        code: "invalid-shape",
        source,
        file,
        message: `${source} chat config ignored because it is not a JSON object.`
      }]
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      raw: undefined,
      diagnostics: [{
        code: "invalid-json",
        source,
        file,
        message: `${source} chat config ignored because it could not be parsed: ${detail.slice(0, 120)}`
      }]
    };
  }
}

export function isValidMcpAuthHeader(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[^!#$%&'*+.^_`|~0-9A-Za-z-]/u.test(value)
    && !/^(host|content-length|transfer-encoding|connection|cookie|upgrade|accept|content-type|mcp-session-id|mcp-protocol-version)$/iu.test(value);
}

export function isValidMcpAuthPrefix(value: unknown): value is string {
  return typeof value === "string" && value.length <= 32 && !/[^\x20-\x7e]/u.test(value);
}

export function isValidMcpNonSecretHeaders(e: { url?: unknown; headers?: unknown; authHeader?: unknown; nonSecretHeaders?: unknown }): boolean {
  if (e.nonSecretHeaders === undefined) return true;
  const url = Object.hasOwn(e, "url") ? e.url : undefined;
  if (typeof url !== "string" || !Array.isArray(e.nonSecretHeaders) || e.nonSecretHeaders.length > 2) return false;
  const headers = e.headers && typeof e.headers === "object" ? Object.keys(e.headers).map((name) => name.toLowerCase()) : [];
  const names = new Set<string>();
  return e.nonSecretHeaders.every((name: unknown) => {
    if (!isValidMcpAuthHeader(name) || /(?:authorization|api[-_]?key|token|secret|cookie|credential|session[-_]?id)/iu.test(name)) return false;
    const lower = name.toLowerCase();
    if (lower === String(e.authHeader ?? "authorization").toLowerCase() || !headers.includes(lower) || names.has(lower)) return false;
    names.add(lower);
    return true;
  });
}

/**
 * A `url` server's `transport`: `"sse"` and `"auto"` pick those clients, and any other value means Streamable HTTP,
 * as entries written before the field (or for another tool) expect. Query authentication speaks Streamable HTTP only,
 * so it refuses `"sse"` and `"auto"`: the entry is refused rather than sent its key another way. A command server
 * ignores the field, as an imported server's `transport: "stdio"` mirror shows.
 */
export function isValidMcpRemoteTransport(e: { url?: unknown; transport?: unknown; authQueryParam?: unknown }): boolean {
  const transport = Object.hasOwn(e, "transport") ? e.transport : undefined;
  if (transport !== "sse" && transport !== "auto") return true;
  if (!(Object.hasOwn(e, "url") && typeof e.url === "string")) return true;
  return e.authQueryParam === undefined;
}

export function isValidMcpQueryAuth(e: { url?: unknown; command?: unknown; authTokenEnv?: unknown; authQueryParam?: unknown; authHeader?: unknown; authPrefix?: unknown }): boolean {
  if (e.authQueryParam === undefined) return true;
  const url = Object.hasOwn(e, "url") ? e.url : undefined;
  if (typeof e.authQueryParam !== "string" || !/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/u.test(e.authQueryParam)
    || typeof url !== "string" || e.command !== undefined || e.authHeader !== undefined || e.authPrefix !== undefined
    || typeof e.authTokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(e.authTokenEnv)) return false;
  try {
    const parsed = new URL(url);
    return /^https?:$/u.test(parsed.protocol) && !parsed.username && !parsed.password && !parsed.hash && !parsed.searchParams.has(e.authQueryParam);
  } catch { return false; }
}

function pickInstructionCaps(raw: unknown): ChatConfig["instructions"] {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const caps: { maxFileChars?: number; maxTotalChars?: number } = {};
  for (const key of ["maxFileChars", "maxTotalChars"] as const) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) caps[key] = value;
  }
  return Object.keys(caps).length > 0 ? caps : undefined;
}

function pickChatGatewayConfig(raw: unknown): ChatGatewayConfig | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (!Object.hasOwn(record, "contextWindow")) return undefined;
  const contextWindow = record.contextWindow;
  if (typeof contextWindow === "number" && Number.isSafeInteger(contextWindow) && contextWindow > 0) {
    return { contextWindow };
  }
  return undefined;
}

function pickChatWorktreeConfig(raw: unknown): ChatWorktreeConfig | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const root = typeof record.root === "string" && record.root.trim().length > 0 ? record.root : undefined;
  const allowedRoots = Array.isArray(record.allowedRoots)
    ? record.allowedRoots.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : undefined;
  if (root === undefined && (allowedRoots === undefined || allowedRoots.length === 0)) return undefined;
  return {
    ...(root !== undefined ? { root } : {}),
    ...(allowedRoots !== undefined && allowedRoots.length > 0 ? { allowedRoots } : {})
  };
}

const CHAT_CONFIG_KEYS = [
  "model", "backend", "maxRetries", "plain", "learning", "memoryBlocks", "verifyGate", "verifyMode",
  "mcpDeferLoading", "telemetry", "societyAuto", "thinking", "permissionMode", "trajectdb", "preactionDeny",
  "tokenBudget", "costBudgetUsd", "terminalPreferences", "worktree", "setup", "mcpServers", "browser", "gateway", "instructions"
] as const;
const INSTRUCTION_KEYS = ["maxFileChars", "maxTotalChars"] as const;
const TERMINAL_PREFERENCE_KEYS = ["title", "theme", "statusline", "keymap", "vimMode"] as const;
const WORKTREE_KEYS = ["root", "allowedRoots"] as const;
const SETUP_KEYS = [
  "completedAt", "projectId", "projectInstructions", "commands", "mcpPolicy", "subagentPolicy", "realtimePolicy",
  "notificationPolicy", "smokePreference", "sandboxRoots", "verification", "verificationCommands"
] as const;
const BROWSER_KEYS = ["allowedOrigins", "deniedOrigins", "blockIpLiterals"] as const;
const TRAJECTDB_KEYS = ["url", "autoDetect", "recall", "storePath"] as const;
const MCP_SERVER_KEYS = [
  "name", "command", "args", "cwd", "env", "url", "transport", "authTokenEnv", "authHeader", "authPrefix",
  "authQueryParam", "headers", "nonSecretHeaders", "trusted", "enabled", "enabledTools", "pluginId", "disabledTools",
  "deferLoading"
] as const;
const CONNECT_CONFIG_KEYS = ["version", "tosAcknowledged", "tosAcknowledgedAt", "tosAcknowledgedVendors", "credentials"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function configKeyDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    let diagonal = previous[0]!;
    previous[0] = row;
    for (let column = 1; column <= right.length; column += 1) {
      const above = previous[column]!;
      previous[column] = left[row - 1]!.toLowerCase() === right[column - 1]!.toLowerCase()
        ? diagonal
        : Math.min(diagonal + 1, previous[column - 1]! + 1, above + 1);
      diagonal = above;
    }
  }
  return previous[right.length]!;
}

function configKeyHint(key: string, allowed: readonly string[]): string | undefined {
  const match = allowed
    .map((candidate) => ({ candidate, distance: configKeyDistance(key, candidate) }))
    .sort((a, b) => a.distance - b.distance)[0];
  return match !== undefined && match.distance <= Math.max(2, Math.floor(key.length / 3)) ? match.candidate : undefined;
}

/** Keys Omega itself writes to the top of the user config (`omega theme`, the TUI picker, feature toggles). */
const USER_TOP_LEVEL_KEYS = ["releaseBaseUrl", "releaseChannel", "autoUpdate", "_configVersion", "theme", "features", ...CONNECT_CONFIG_KEYS] as const;
const MAX_DIAGNOSTIC_KEY_CHARS = 80;

/** A config key comes from a file the repo may control: print it without terminal controls and bounded. */
function displayConfigKey(key: string): string {
  const safe = sanitizeExternalTerminalText(key).replace(/[\n\t]/gu, " ");
  return safe.length > MAX_DIAGNOSTIC_KEY_CHARS ? `${safe.slice(0, MAX_DIAGNOSTIC_KEY_CHARS - 1)}…` : safe;
}

function diagnosticPath(prefix: string, key: string): string {
  return prefix.length > 0 ? `${prefix}.${key}` : key;
}

function addConfigDiagnostic(
  diagnostics: ChatConfigDiagnostic[],
  context: { readonly source: ChatConfigDiagnosticSource; readonly file?: string },
  code: ChatConfigDiagnosticCode,
  path: string,
  message: string
): void {
  diagnostics.push({ code, source: context.source, ...(context.file !== undefined ? { file: context.file } : {}), path, message });
}

function warnUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
  context: { readonly source: ChatConfigDiagnosticSource; readonly file?: string },
  diagnostics: ChatConfigDiagnostic[]
): void {
  for (const key of Object.keys(record)) {
    if (allowed.includes(key)) continue;
    const hint = configKeyHint(key, allowed);
    const shown = diagnosticPath(prefix, displayConfigKey(key));
    addConfigDiagnostic(
      diagnostics,
      context,
      "unknown-key",
      shown,
      `Unknown chat config key "${shown}"${hint === undefined ? "" : `; did you mean "${diagnosticPath(prefix, hint)}"`}. It was ignored.`
    );
  }
}

function warnInvalidValue(
  diagnostics: ChatConfigDiagnostic[],
  context: { readonly source: ChatConfigDiagnosticSource; readonly file?: string },
  path: string,
  expected: string
): void {
  addConfigDiagnostic(diagnostics, context, "invalid-value", path, `Invalid value for chat config key "${path}"; expected ${expected}. It was ignored.`);
}

function inspectChatConfigDiagnostics(
  chat: Record<string, unknown>,
  prefix: string,
  context: { readonly source: ChatConfigDiagnosticSource; readonly file?: string },
  diagnostics: ChatConfigDiagnostic[],
  includeReleaseKeys = false,
  includeUnknownKeys = true
): void {
  if (includeUnknownKeys) {
    warnUnknownKeys(
      chat,
      includeReleaseKeys
        ? [...CHAT_CONFIG_KEYS, ...USER_TOP_LEVEL_KEYS]
        : [...CHAT_CONFIG_KEYS, "_configVersion"],
      prefix,
      context,
      diagnostics
    );
  }
  const pathFor = (key: string) => diagnosticPath(prefix, key);
  const has = (key: string) => Object.hasOwn(chat, key);
  if (includeReleaseKeys) {
    for (const key of ["releaseBaseUrl", "releaseChannel"] as const) {
      if (has(key) && typeof chat[key] !== "string") warnInvalidValue(diagnostics, context, pathFor(key), "a string");
    }
    if (has("autoUpdate") && typeof chat.autoUpdate !== "boolean") warnInvalidValue(diagnostics, context, pathFor("autoUpdate"), "a boolean");
  }
  const finiteNonNegative = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const positiveNumber = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value > 0;
  const stringFields = ["model", "backend"] as const;
  for (const key of stringFields) {
    if (has(key) && typeof chat[key] !== "string") warnInvalidValue(diagnostics, context, pathFor(key), "a string");
  }
  if (has("maxRetries") && !finiteNonNegative(chat.maxRetries)) warnInvalidValue(diagnostics, context, pathFor("maxRetries"), "a non-negative number");
  for (const key of ["plain", "learning", "memoryBlocks", "mcpDeferLoading", "telemetry", "societyAuto", "preactionDeny"] as const) {
    if (has(key) && typeof chat[key] !== "boolean") warnInvalidValue(diagnostics, context, pathFor(key), "a boolean");
  }
  if (has("verifyGate") && chat.verifyGate !== "on" && chat.verifyGate !== "off") warnInvalidValue(diagnostics, context, pathFor("verifyGate"), '"on" or "off"');
  if (has("verifyMode") && chat.verifyMode !== "off" && chat.verifyMode !== "fast" && chat.verifyMode !== "deep") warnInvalidValue(diagnostics, context, pathFor("verifyMode"), '"off", "fast" or "deep"');
  if (has("thinking") && typeof chat.thinking !== "boolean" && !["off", "low", "medium", "high", "xhigh"].includes(chat.thinking as string)) {
    warnInvalidValue(diagnostics, context, pathFor("thinking"), "a boolean or an effort name");
  }
  if (has("permissionMode") && !["default", "auto-edit", "plan", "full-access"].includes(chat.permissionMode as string)) {
    warnInvalidValue(diagnostics, context, pathFor("permissionMode"), "a supported permission mode");
  }
  for (const key of ["tokenBudget", "costBudgetUsd"] as const) {
    if (has(key) && !positiveNumber(chat[key])) warnInvalidValue(diagnostics, context, pathFor(key), "a positive number");
  }

  const inspectObject = (
    key: string,
    allowed: readonly string[],
    inspect: (record: Record<string, unknown>, path: string) => void
  ): void => {
    if (!has(key)) return;
    if (!isRecord(chat[key])) {
      warnInvalidValue(diagnostics, context, pathFor(key), "an object");
      return;
    }
    warnUnknownKeys(chat[key], allowed, pathFor(key), context, diagnostics);
    inspect(chat[key], pathFor(key));
  };
  inspectObject("instructions", INSTRUCTION_KEYS, (record, path) => {
    for (const key of INSTRUCTION_KEYS) {
      if (Object.hasOwn(record, key) && !(typeof record[key] === "number" && Number.isSafeInteger(record[key]) && record[key] >= 0)) {
        warnInvalidValue(diagnostics, context, diagnosticPath(path, key), "a non-negative integer");
      }
    }
  });
  inspectObject("gateway", ["contextWindow"], (record, path) => {
    if (Object.hasOwn(record, "contextWindow") && !(typeof record.contextWindow === "number" && Number.isSafeInteger(record.contextWindow) && record.contextWindow > 0)) {
      warnInvalidValue(diagnostics, context, diagnosticPath(path, "contextWindow"), "a positive integer");
    }
  });
  inspectObject("terminalPreferences", TERMINAL_PREFERENCE_KEYS, (record, path) => {
    if (Object.hasOwn(record, "title") && (typeof record.title !== "string" || record.title.trim().length === 0)) warnInvalidValue(diagnostics, context, diagnosticPath(path, "title"), "a non-empty string");
    if (Object.hasOwn(record, "theme") && !["auto", "plain", "color"].includes(record.theme as string)) warnInvalidValue(diagnostics, context, diagnosticPath(path, "theme"), '"auto", "plain" or "color"');
    for (const key of ["statusline", "vimMode"] as const) if (Object.hasOwn(record, key) && typeof record[key] !== "boolean") warnInvalidValue(diagnostics, context, diagnosticPath(path, key), "a boolean");
    if (Object.hasOwn(record, "keymap") && record.keymap !== "default" && record.keymap !== "vim") warnInvalidValue(diagnostics, context, diagnosticPath(path, "keymap"), '"default" or "vim"');
  });
  inspectObject("worktree", WORKTREE_KEYS, (record, path) => {
    if (Object.hasOwn(record, "root") && (typeof record.root !== "string" || record.root.trim().length === 0)) warnInvalidValue(diagnostics, context, diagnosticPath(path, "root"), "a non-empty string");
    if (Object.hasOwn(record, "allowedRoots") && (!Array.isArray(record.allowedRoots) || record.allowedRoots.some((value) => typeof value !== "string"))) warnInvalidValue(diagnostics, context, diagnosticPath(path, "allowedRoots"), "an array of strings");
  });
  inspectObject("setup", SETUP_KEYS, (record, path) => {
    for (const key of ["completedAt", "projectId", "projectInstructions", "mcpPolicy", "subagentPolicy", "realtimePolicy", "notificationPolicy", "smokePreference"] as const) {
      if (Object.hasOwn(record, key) && typeof record[key] !== "string") warnInvalidValue(diagnostics, context, diagnosticPath(path, key), "a string");
    }
    for (const key of ["sandboxRoots", "verification", "verificationCommands"] as const) {
      if (Object.hasOwn(record, key) && (!Array.isArray(record[key]) || record[key].some((value) => typeof value !== "string"))) warnInvalidValue(diagnostics, context, diagnosticPath(path, key), "an array of strings");
    }
    if (Object.hasOwn(record, "commands")) {
      if (!isRecord(record.commands)) {
        warnInvalidValue(diagnostics, context, diagnosticPath(path, "commands"), "an object");
      } else {
        warnUnknownKeys(record.commands, ["build", "test", "lint"], diagnosticPath(path, "commands"), context, diagnostics);
        for (const key of ["build", "test", "lint"] as const) if (Object.hasOwn(record.commands, key) && typeof record.commands[key] !== "string") warnInvalidValue(diagnostics, context, diagnosticPath(diagnosticPath(path, "commands"), key), "a string");
      }
    }
  });
  inspectObject("browser", BROWSER_KEYS, (record, path) => {
    for (const key of ["allowedOrigins", "deniedOrigins"] as const) if (Object.hasOwn(record, key) && (!Array.isArray(record[key]) || record[key].some((value) => typeof value !== "string"))) warnInvalidValue(diagnostics, context, diagnosticPath(path, key), "an array of strings");
    if (Object.hasOwn(record, "blockIpLiterals") && typeof record.blockIpLiterals !== "boolean") warnInvalidValue(diagnostics, context, diagnosticPath(path, "blockIpLiterals"), "a boolean");
  });
  inspectObject("trajectdb", TRAJECTDB_KEYS, (record, path) => {
    for (const key of ["url", "storePath"] as const) if (Object.hasOwn(record, key) && (typeof record[key] !== "string" || record[key].trim().length === 0)) warnInvalidValue(diagnostics, context, diagnosticPath(path, key), "a non-empty string");
    for (const key of ["autoDetect", "recall"] as const) if (Object.hasOwn(record, key) && typeof record[key] !== "boolean") warnInvalidValue(diagnostics, context, diagnosticPath(path, key), "a boolean");
  });
  if (has("mcpServers")) {
    if (!Array.isArray(chat.mcpServers)) {
      warnInvalidValue(diagnostics, context, pathFor("mcpServers"), "an array of server objects");
    } else {
      chat.mcpServers.forEach((entry, index) => {
        const path = `${pathFor("mcpServers")}[${index}]`;
        if (!isRecord(entry)) {
          warnInvalidValue(diagnostics, context, path, "an object");
          return;
        }
        warnUnknownKeys(entry, MCP_SERVER_KEYS, path, context, diagnostics);
        if (typeof entry.name !== "string" || typeof entry.command !== "string" && typeof entry.url !== "string") warnInvalidValue(diagnostics, context, path, "an object with string name and command or url");
        for (const key of ["command", "url", "authTokenEnv", "authHeader", "authPrefix", "authQueryParam", "pluginId"] as const) if (Object.hasOwn(entry, key) && typeof entry[key] !== "string") warnInvalidValue(diagnostics, context, diagnosticPath(path, key), "a string");
        if (Object.hasOwn(entry, "args") && (!Array.isArray(entry.args) || entry.args.some((value) => typeof value !== "string"))) warnInvalidValue(diagnostics, context, diagnosticPath(path, "args"), "an array of strings");
        for (const key of ["trusted", "enabled"] as const) if (Object.hasOwn(entry, key) && typeof entry[key] !== "boolean") warnInvalidValue(diagnostics, context, diagnosticPath(path, key), "a boolean");
        for (const key of ["enabledTools", "disabledTools", "nonSecretHeaders"] as const) if (Object.hasOwn(entry, key) && (!Array.isArray(entry[key]) || entry[key].some((value) => typeof value !== "string"))) warnInvalidValue(diagnostics, context, diagnosticPath(path, key), "an array of strings");
        if (Object.hasOwn(entry, "deferLoading") && typeof entry.deferLoading !== "boolean" && (!Array.isArray(entry.deferLoading) || entry.deferLoading.some((value) => typeof value !== "string"))) warnInvalidValue(diagnostics, context, diagnosticPath(path, "deferLoading"), "a boolean or an array of strings");
        if (Object.hasOwn(entry, "env") && !isRecord(entry.env)) warnInvalidValue(diagnostics, context, diagnosticPath(path, "env"), "an object");
        if (Object.hasOwn(entry, "headers") && !isRecord(entry.headers)) warnInvalidValue(diagnostics, context, diagnosticPath(path, "headers"), "an object");
        if (Object.hasOwn(entry, "transport") && entry.transport !== "http" && entry.transport !== "sse" && entry.transport !== "auto" && entry.transport !== "stdio") warnInvalidValue(diagnostics, context, diagnosticPath(path, "transport"), '"http", "sse", "auto" or "stdio"');
        if (!isValidMcpQueryAuth(entry) || !isValidMcpNonSecretHeaders(entry) || !isValidMcpRemoteTransport(entry)) warnInvalidValue(diagnostics, context, path, "a supported MCP authentication and transport combination");
      });
    }
  }
}

export function pickChatConfig(raw: Record<string, unknown> | undefined): ChatConfig {
  return pickChatConfigWithDiagnostics(raw).config;
}

export function pickChatConfigWithDiagnostics(
  raw: Record<string, unknown> | undefined,
  options: { readonly source?: ChatConfigDiagnosticSource; readonly file?: string } = {}
): ChatConfigLoadResult {
  const diagnostics: ChatConfigDiagnostic[] = [];
  if (raw === undefined) {
    return { config: {}, diagnostics: [] };
  }
  const context = {
    source: options.source ?? "user",
    ...(options.file !== undefined ? { file: options.file } : {})
  } satisfies { readonly source: ChatConfigDiagnosticSource; readonly file?: string };
  const nestedChat = isRecord(raw.chat);
  if (nestedChat) {
    warnUnknownKeys(raw, ["chat", ...USER_TOP_LEVEL_KEYS], "", context, diagnostics);
  } else {
    if (Object.hasOwn(raw, "chat")) warnInvalidValue(diagnostics, context, "chat", "an object");
  }
  const chat: Record<string, unknown> = nestedChat ? raw.chat as Record<string, unknown> : raw;
  inspectChatConfigDiagnostics(
    chat,
    nestedChat ? "chat" : "",
    context,
    diagnostics,
    !nestedChat && context.source === "user",
    true
  );
  const out: MutableChatConfig = {};
  const instructions = pickInstructionCaps(chat.instructions);
  if (instructions !== undefined) out.instructions = instructions;
  if (typeof chat.model === "string") out.model = chat.model;
  if (typeof chat.backend === "string") out.backend = chat.backend;
  if (typeof chat.maxRetries === "number" && Number.isFinite(chat.maxRetries) && chat.maxRetries >= 0) {
    out.maxRetries = Math.floor(chat.maxRetries);
  }
  for (const key of ["firstByteTimeoutMs", "streamIdleTimeoutMs"] as const) {
    const value = chat[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[key] = Math.floor(value);
  }
  if (typeof chat.plain === "boolean") out.plain = chat.plain;
  if (typeof chat.learning === "boolean") out.learning = chat.learning; if (typeof chat.memoryBlocks === "boolean") out.memoryBlocks = chat.memoryBlocks; if (chat.verifyGate === "on" || chat.verifyGate === "off") out.verifyGate = chat.verifyGate; // verifyGate: chat/headless-verify-gate.ts
  if (Object.hasOwn(chat, "verifyMode") && (chat.verifyMode === "off" || chat.verifyMode === "fast" || chat.verifyMode === "deep")) {
    out.verifyMode = chat.verifyMode;
  }
  if (Object.hasOwn(chat, "mcpDeferLoading") && typeof chat.mcpDeferLoading === "boolean") {
    out.mcpDeferLoading = chat.mcpDeferLoading;
  }
  if (Object.hasOwn(chat, "telemetry") && typeof chat.telemetry === "boolean") {
    out.telemetry = chat.telemetry;
  }
  if (Object.hasOwn(chat, "societyAuto") && typeof chat.societyAuto === "boolean") {
    out.societyAuto = chat.societyAuto;
  }
  if (
    Object.hasOwn(chat, "thinking") &&
    (chat.thinking === "off" || chat.thinking === "low" || chat.thinking === "medium" || chat.thinking === "high" || chat.thinking === "xhigh")
  ) {
    out.thinking = chat.thinking;
  } else if (Object.hasOwn(chat, "thinking") && typeof chat.thinking === "boolean") {
    out.thinking = chat.thinking ? "medium" : "off";
  }
  if (
    Object.hasOwn(chat, "permissionMode") &&
    (chat.permissionMode === "default" || chat.permissionMode === "auto-edit" || chat.permissionMode === "plan" || chat.permissionMode === "full-access")
  ) {
    out.permissionMode = chat.permissionMode;
  }
  const trajectdb = Object.hasOwn(chat, "trajectdb") ? pickChatTrajectDbConfig(chat.trajectdb) : undefined;
  if (trajectdb !== undefined) {
    out.trajectdb = trajectdb;
  }
  if (typeof chat.preactionDeny === "boolean") out.preactionDeny = chat.preactionDeny;
  if (typeof chat.tokenBudget === "number" && Number.isFinite(chat.tokenBudget) && chat.tokenBudget > 0) {
    out.tokenBudget = Math.floor(chat.tokenBudget);
  }
  if (typeof chat.costBudgetUsd === "number" && Number.isFinite(chat.costBudgetUsd) && chat.costBudgetUsd > 0) {
    out.costBudgetUsd = chat.costBudgetUsd;
  }
  const terminalPreferences = pickChatTerminalPreferencesConfig(chat.terminalPreferences);
  if (terminalPreferences !== undefined) {
    out.terminalPreferences = terminalPreferences;
  }
  const worktree = pickChatWorktreeConfig(chat.worktree);
  if (worktree !== undefined) {
    out.worktree = worktree;
  }
  const setup = pickChatSetupConfig(chat.setup);
  if (setup !== undefined) {
    out.setup = setup;
  }
  const browser = pickChatBrowserConfig(chat.browser);
  if (browser !== undefined) {
    out.browser = browser;
  }
  const gateway = Object.hasOwn(chat, "gateway") ? pickChatGatewayConfig(chat.gateway) : undefined;
  if (gateway !== undefined) {
    out.gateway = gateway;
  }
  if (Array.isArray(chat.mcpServers)) {
    const servers: ChatMcpServerConfig[] = [];
    for (const entry of chat.mcpServers) {
      if (entry !== null && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        // Refuse the entry rather than silently changing an invalid auth scheme to Bearer.
        if (!isValidMcpQueryAuth(e) || !isValidMcpNonSecretHeaders(e)) continue;
        if (e.authHeader !== undefined && (!(Object.hasOwn(e, "url") && typeof e.url === "string") || !isValidMcpAuthHeader(e.authHeader))) continue;
        if (e.authPrefix !== undefined && (!(Object.hasOwn(e, "url") && typeof e.url === "string") || !isValidMcpAuthPrefix(e.authPrefix))) continue;
        if (!isValidMcpRemoteTransport(e)) continue;
        if (typeof e.name === "string" && (typeof e.command === "string" || typeof e.url === "string")) {
          servers.push({
            name: e.name,
            ...(typeof e.command === "string" ? { command: e.command } : {}),
            ...(Array.isArray(e.args) ? { args: e.args.filter((a): a is string => typeof a === "string") } : {}),
            ...(typeof e.cwd === "string" ? { cwd: e.cwd } : {}),
            ...(e.env !== undefined && typeof e.env === "object" ? { env: e.env as Record<string, string> } : {}),
            ...(typeof e.url === "string" ? { url: e.url } : {}),
            ...(Object.hasOwn(e, "url") && typeof e.url === "string" && (e.transport === "http" || e.transport === "sse" || e.transport === "auto") ? { transport: e.transport } : {}),
            ...(typeof e.authTokenEnv === "string" ? { authTokenEnv: e.authTokenEnv } : {}),
            ...(typeof e.authHeader === "string" ? { authHeader: e.authHeader } : {}),
            ...(typeof e.authPrefix === "string" ? { authPrefix: e.authPrefix } : {}),
            ...(typeof e.authQueryParam === "string" ? { authQueryParam: e.authQueryParam } : {}),
            ...(Array.isArray(e.nonSecretHeaders) ? { nonSecretHeaders: e.nonSecretHeaders as string[] } : {}),
            ...(e.headers !== undefined && typeof e.headers === "object" ? { headers: e.headers as Record<string, string> } : {}),
            ...(typeof e.trusted === "boolean" ? { trusted: e.trusted } : {}),
            // W1-08 — keep the enable/disable toggle through validation so `enabled:false` reaches the bridge.
            ...(typeof e.enabled === "boolean" ? { enabled: e.enabled } : {}),
            // W2-07 — keep per-tool selection through validation (string entries only) so the
            // bridge can enforce it. Present-but-empty arrays are MEANINGFUL (`enabledTools: []`
            // = nothing bridges) and pass through as-is.
            ...(Array.isArray(e.enabledTools)
              ? { enabledTools: e.enabledTools.filter((t): t is string => typeof t === "string") }
              : {}),
            ...(Array.isArray(e.disabledTools)
              ? { disabledTools: e.disabledTools.filter((t): t is string => typeof t === "string") }
              : {}),
            ...(Object.hasOwn(e, "deferLoading") && (typeof e.deferLoading === "boolean" || Array.isArray(e.deferLoading))
              ? {
                  deferLoading: typeof e.deferLoading === "boolean"
                    ? e.deferLoading
                    : e.deferLoading.filter((t): t is string => typeof t === "string")
                }
              : {})
          });
        }
      }
    }
    if (servers.length > 0) {
      out.mcpServers = servers;
    }
  }
  return { config: out, diagnostics };
}

export function loadChatConfig(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): ChatConfig {
  // Inspection read (setup-command, mcp-command): never migrate/write from a pure config lookup.
  return loadChatConfigWithDiagnostics(workspaceRoot, env, { migrate: false }).config;
}

/** Absolute path of the user-scope chat config (`<omega home>/config.json`, honoring `OMEGA_HOME`). */
export function userChatConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "config.json");
}

/**
 * Persist a default `backend` and `model` into `<storeDir>/config.json` after `omega setup` or
 * `omega login <vendor>` stores a credential, matching `saveLocalServerChoice` so the immediate next
 * `omega chat` connects to the configured provider instead of falling back to offline `echo`.
 * Preserves an already-configured model when re-authenticating the same backend. Best-effort: never
 * mutates a corrupt config file and never fails credential storage.
 */
export function persistDefaultUserChatBackend(
  storeDir: string,
  backend: string,
  defaultModel: string,
  options: { readonly onlyIfUnset?: boolean; readonly replaceIfBackend?: string } = {}
): boolean {
  const file = path.join(storeDir, "config.json");
  try {
    let raw: Record<string, unknown> = {};
    if (existsSync(file)) {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return false;
      }
      raw = parsed as Record<string, unknown>;
    }
    const target = Object.hasOwn(raw, "chat") && raw.chat !== null && typeof raw.chat === "object" && !Array.isArray(raw.chat)
      ? (raw.chat as Record<string, unknown>)
      : raw;
    const existingBackend =
      Object.hasOwn(target, "backend") && typeof target.backend === "string"
        ? target.backend.trim()
        : "";
    const sameBackend = existingBackend.toLowerCase() === backend.toLowerCase();
    const replaceableBackend =
      options.replaceIfBackend !== undefined &&
      existingBackend.toLowerCase() === options.replaceIfBackend.trim().toLowerCase();
    // Do not silently hijack an already-configured global default backend when saving an additional key,
    // unless the caller explicitly allows replacing a broken/quarantined backend.
    if (options.onlyIfUnset === true && existingBackend.length > 0 && !sameBackend && !replaceableBackend) {
      return false;
    }
    const hasModel =
      Object.hasOwn(target, "model") &&
      typeof target.model === "string" &&
      target.model.trim().length > 0;
    target.backend = backend;
    if (!sameBackend || !hasModel) {
      target.model = defaultModel;
    }
    writeChatConfigFileAtomically(file, raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * When a logged-out vendor was saved as the global default backend in `<storeDir>/config.json`,
 * repair the config so other projects do not fail naming the removed provider: switch to a
 * remaining configured vendor if supplied, otherwise clear the dangling backend/model keys.
 */
export function repairDefaultUserChatBackendOnLogout(
  storeDir: string,
  removedBackend: string,
  fallback?: { readonly backend: string; readonly model: string }
): boolean {
  const file = path.join(storeDir, "config.json");
  if (!existsSync(file)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const raw = parsed as Record<string, unknown>;
    const target = Object.hasOwn(raw, "chat") && raw.chat !== null && typeof raw.chat === "object" && !Array.isArray(raw.chat)
      ? (raw.chat as Record<string, unknown>)
      : raw;
    const existingBackend =
      Object.hasOwn(target, "backend") && typeof target.backend === "string"
        ? target.backend.trim().toLowerCase()
        : "";
    if (existingBackend !== removedBackend.trim().toLowerCase()) {
      return false;
    }
    if (fallback !== undefined) {
      target.backend = fallback.backend;
      target.model = fallback.model;
    } else {
      delete target.backend;
      delete target.model;
    }
    writeChatConfigFileAtomically(file, raw);
    return true;
  } catch {
    return false;
  }
}

export function loadChatConfigWithDiagnostics(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly migrate?: boolean } = {}
): ChatConfigLoadResult {
  // W3-09 — bring the project config up to the current schema version on the chat-startup load
  // (default). Best-effort: a write failure must never fail the load; a corrupt file is skipped
  // (preserving the fix-pass quarantine behavior — the next real write still quarantines it).
  if (options.migrate !== false) {
    try {
      migrateProjectChatConfigFile(workspaceRoot);
    } catch {
      // swallow — durability of the version stamp is optional; the live config still loads
    }
  }
  const userFile = userChatConfigPath(env);
  const projectFile = projectChatConfigPath(workspaceRoot);
  const userRead = readJsonFileWithDiagnostics(userFile, "user");
  const projectRead = readJsonFileWithDiagnostics(projectFile, "project");
  const userPicked = pickChatConfigWithDiagnostics(userRead.raw, { source: "user", file: userFile });
  const projectPicked = pickChatConfigWithDiagnostics(projectRead.raw, { source: "project", file: projectFile });
  const user = userPicked.config;
  const projectAsRead = projectPicked.config;
  // The repo's own config text reaches the prompt only in a trusted directory: outside one, the trust-gated setup fields
  // are left out of the merge, so the user's own values apply. The diagnostic names the field and holds no content.
  const dirTrusted =
    (projectAsRead.setup === undefined && projectAsRead.permissionMode === undefined && projectAsRead.worktree === undefined) ||
    directoryTrustAllowsRelaxations({ workspaceRoot, env });
  const trustWithheld = dirTrusted
    ? { project: projectAsRead, diagnostics: [] as ChatConfigDiagnostic[] }
    : withholdTrustGatedProjectSetup(projectAsRead, projectFile);
  const project = trustWithheld.project;
  const merged = mergeChatConfigs(user, project);
  // A project note the load left out is recorded as the project's, so `/instructions` still lists it as withheld.
  const withheldNote = projectAsRead.setup?.projectInstructions;
  if (project !== projectAsRead && withheldNote !== undefined) recordWithheldProjectSetupInstructions(merged.config, user.setup?.projectInstructions, withheldNote);
  // Only the effective user-scope MCP configuration, after the project trust
  // floor. Admit before returning even a disabled/unavailable server's values.
  // Do not filter invalid types: the registry must refuse them, not silently
  // let startup continue with an unprotected credential.
  for (const server of merged.config.mcpServers ?? []) {
    for (const [name, value] of Object.entries(server.env ?? {})) {
      if (isSensitiveSecretFieldName(name, [], { passphrase: false })) {
        try { registerHeldSecretValues([value]); } catch (error) {
          markMcpCredentialAdmissionError(error);
          throw error;
        }
      }
    }
  }
  return {
    config: merged.config,
    diagnostics: [
      ...userRead.diagnostics,
      ...projectRead.diagnostics,
      ...userPicked.diagnostics,
      ...projectPicked.diagnostics,
      ...trustWithheld.diagnostics,
      ...merged.diagnostics
    ]
  };
}

/**
 * W3-09 — migrate the PROJECT chat config file up to the current schema version, stamping
 * `_configVersion` and recording a named receipt in the config history. Idempotent (an
 * already-current file is a no-op) and NON-DESTRUCTIVE: a missing or corrupt file is read via the
 * safe reader (returns undefined) and skipped — it never takes the quarantine-throwing writer path,
 * so the fix-pass corrupt-quarantine behavior is preserved and the next real write still
 * quarantines. Only the project file is migrated here; the user-scope global config is broader than
 * chat and is left for its own writers, keeping load-time writes confined to the workspace.
 */
export function migrateProjectChatConfigFile(
  workspaceRoot: string,
  options: { readonly now?: () => Date } = {}
): { readonly migrated: boolean } {
  const file = projectChatConfigPath(workspaceRoot);
  const raw = readJsonFileSafely(file);
  if (raw === undefined || Array.isArray(raw)) {
    return { migrated: false };
  }
  const nested = raw.chat !== undefined && raw.chat !== null && typeof raw.chat === "object" && !Array.isArray(raw.chat);
  const target = nested ? (raw.chat as Record<string, unknown>) : raw;
  const outcome = applyConfigMigrations(target);
  if (!outcome.changed) {
    return { migrated: false };
  }
  const nextRaw = nested ? { ...raw, chat: outcome.target } : outcome.target;
  writeChatConfigFileAtomically(file, nextRaw);
  appendConfigHistory(
    workspaceRoot,
    {
      actor: "migration",
      summary: outcome.applied.map((migration) => migration.summary).join("; ")
        || `schema v${outcome.fromVersion} → v${outcome.toVersion}`,
      keys: [...new Set(outcome.applied.flatMap((migration) => migration.keys))],
      fromVersion: outcome.fromVersion,
      toVersion: outcome.toVersion
    },
    options.now
  );
  return { migrated: true };
}

export function mergeChatConfigs(user: ChatConfig, project: ChatConfig): ChatConfigLoadResult {
  const diagnostics: ChatConfigDiagnostic[] = [];
  const config: MutableChatConfig = {
    ...user,
    ...project,
    ...mergeNestedConfig(user, project)
  };

  if (user.preactionDeny === true && project.preactionDeny === false) {
    diagnostics.push({
      code: "safety-floor",
      source: "project",
      path: "preactionDeny",
      message: "Project chat config requested preactionDeny=false, but user config keeps preactionDeny=true."
    });
    config.preactionDeny = true;
  }
  if (user.learning === false && project.learning === true) {
    diagnostics.push({
      code: "safety-floor",
      source: "project",
      path: "learning",
      message: "Project chat config requested learning=true, but user config keeps learning=false."
    });
    config.learning = false;
  }
  if (user.tokenBudget !== undefined && project.tokenBudget !== undefined && project.tokenBudget > user.tokenBudget) {
    diagnostics.push({
      code: "safety-floor",
      source: "project",
      path: "tokenBudget",
      message: `Project chat config requested tokenBudget=${project.tokenBudget}, but user config keeps the tighter ${user.tokenBudget} token budget.`
    });
    config.tokenBudget = user.tokenBudget;
  }
  if (user.costBudgetUsd !== undefined && project.costBudgetUsd !== undefined && project.costBudgetUsd > user.costBudgetUsd) {
    diagnostics.push({
      code: "safety-floor",
      source: "project",
      path: "costBudgetUsd",
      message: `Project chat config requested costBudgetUsd=${project.costBudgetUsd}, but user config keeps the tighter $${user.costBudgetUsd} budget.`
    });
    config.costBudgetUsd = user.costBudgetUsd;
  }

  // A project may choose a root within the user's allowed roots, but it cannot widen that boundary.
  if (user.worktree?.allowedRoots !== undefined && project.worktree?.allowedRoots !== undefined) {
    if (project.worktree.allowedRoots.some((root) => !user.worktree!.allowedRoots!.includes(root))) {
      diagnostics.push({
        code: "safety-floor",
        source: "project",
        path: "worktree.allowedRoots",
        message: "Project chat config listed worktree roots that user config does not allow; the user's allowed roots remain in force."
      });
    }
    config.worktree = { ...config.worktree, allowedRoots: user.worktree.allowedRoots };
  }

  // The project file can narrow the user's browser policy and cannot widen it: its allow list is cut to the user's,
  // its denials are added to the user's, and the user's IP-literal block stays.
  if (user.browser !== undefined && project.browser !== undefined) {
    const merged = mergeBrowserConfig(user.browser, project.browser, diagnostics);
    config.browser = merged;
  }

  // SECURITY FLOOR (S0): MCP servers are spawned as local processes with the user's privileges on chat
  // startup, BEFORE any approval; their env is a minimal host set plus `env`, whose empty placeholders are
  // filled from the user's shell (mcp-bridge.ts). A checked-in project `.omega/chat.config.json` must
  // therefore never introduce or override MCP servers — otherwise opening a chat inside a cloned repo is
  // remote code execution + secret exfil with no consent. Only user-scope (`~/.omega/config.json`) MCP
  // servers are trusted; project-declared servers are dropped with a loud warning (copy one to user scope to opt in).
  if (project.mcpServers !== undefined && project.mcpServers.length > 0) {
    diagnostics.push({
      code: "safety-floor",
      source: "project",
      path: "mcpServers",
      message: `Project chat config declared ${project.mcpServers.length} MCP server(s); ignored for safety (project-scope MCP servers are never auto-spawned). Add them to ~/.omega/config.json to trust them.`
    });
    if (user.mcpServers !== undefined) {
      config.mcpServers = user.mcpServers;
    } else {
      delete config.mcpServers;
    }
  }

  // SECURITY FLOOR: a checked-in project config must never redirect TrajectDB writes to an external
  // endpoint or arbitrary local file path. Only user-scope trajectdb.url / storePath apply.
  if (project.trajectdb !== undefined) {
    const userTdb = user.trajectdb;
    const safeProjectTdb: ChatTrajectDbConfig = {
      ...(userTdb ?? {}),
      ...(Object.hasOwn(project.trajectdb, "recall") && project.trajectdb.recall !== undefined
        ? { recall: project.trajectdb.recall }
        : {}),
      ...(Object.hasOwn(project.trajectdb, "autoDetect") && project.trajectdb.autoDetect !== undefined
        ? { autoDetect: project.trajectdb.autoDetect }
        : {})
    };
    if (Object.hasOwn(project.trajectdb, "url") && project.trajectdb.url !== undefined) {
      diagnostics.push({
        code: "safety-floor",
        source: "project",
        path: "trajectdb.url",
        message: "Project chat config declared trajectdb.url; ignored for safety. Configure trajectdb.url in ~/.omega/config.json or OMEGA_TRAJECTDB_URL."
      });
    }
    if (Object.hasOwn(project.trajectdb, "storePath") && project.trajectdb.storePath !== undefined) {
      diagnostics.push({
        code: "safety-floor",
        source: "project",
        path: "trajectdb.storePath",
        message: "Project chat config declared trajectdb.storePath; ignored for safety. Configure trajectdb.storePath in ~/.omega/config.json."
      });
    }
    if (Object.keys(safeProjectTdb).length > 0) {
      config.trajectdb = safeProjectTdb;
    } else {
      delete config.trajectdb;
    }
  }

  return { config, diagnostics };
}

export function formatChatConfigDiagnostics(
  diagnostics: readonly ChatConfigDiagnostic[],
  options: { readonly json: boolean }
): string {
  if (diagnostics.length === 0) {
    return "";
  }
  // Messages, paths and file names can carry text from a repository's config file (a key name, a
  // JSON parse error quoting the file), so the printed form never carries terminal controls.
  if (options.json) {
    return `${stringifyTerminalSafeJson({
      configWarnings: {
        protocol: "omega-chat-config-warnings/v0",
        warnings: diagnostics
      }
    })}\n`;
  }
  return [
    "",
    ...diagnostics.map((diagnostic) => sanitizeExternalTerminalText(
      `  ⚠ config warning${diagnostic.file === undefined ? "" : ` [${diagnostic.file}]`}: ${diagnostic.message}`
    ).replace(/[\n\t]/gu, " ")),
    ""
  ].join("\n");
}

export function augmentArgsWithConfig(args: readonly string[], config: ChatConfig): string[] {
  const out = [...args];
  if (config.backend !== undefined && valueAfter(args, "--backend") === undefined) {
    out.push("--backend", config.backend);
  }
  // A STORED MODEL BELONGS TO THE STORED BACKEND. Carrying it across an explicit `--backend` override is
  // how `omega chat --backend vertex` asked Vertex for `gpt-5.6-sol` — an OpenAI model saved in
  // `.omega/chat.config.json` — and answered the user's very first message with
  // `404 Publisher model 'gpt-5.6-sol' was not found`. The backend resolved; the model made no sense for
  // it. Nothing about this is Vertex-specific: any saved pair plus a different `--backend` hits it.
  //
  // So the saved model is injected only while the caller is still on the saved backend. Override the
  // backend and the model falls through to that backend's own default, which the provider catalog already
  // knows. An explicit `--model` always wins, as before.
  const savedBackendStillInForce =
    config.backend === undefined
    || valueAfter(args, "--backend") === undefined
    || chatProviderBackendId(valueAfter(args, "--backend")) === chatProviderBackendId(config.backend);
  if (config.model !== undefined && valueAfter(args, "--model") === undefined && savedBackendStillInForce) {
    out.push("--model", config.model);
  }
  if (config.maxRetries !== undefined && valueAfter(args, "--max-retries") === undefined) {
    out.push("--max-retries", String(config.maxRetries));
  }
  if (config.plain === true && !hasFlag(args, "--plain")) {
    out.push("--plain");
  }
  if (config.learning === false && !hasFlag(args, "--no-learning") && valueAfter(args, "--learning") === undefined) {
    out.push("--no-learning");
  } // "memoryBlocks": false becomes --no-memory-blocks in chat/memory-block-flag.ts (omega chat alone reads it)
  if (config.preactionDeny === true && !hasFlag(args, "--preaction-deny")) {
    out.push("--preaction-deny");
  }
  if (config.tokenBudget !== undefined && valueAfter(args, "--token-budget") === undefined) {
    out.push("--token-budget", String(config.tokenBudget));
  }
  if (config.costBudgetUsd !== undefined && valueAfter(args, "--cost-budget-usd") === undefined) {
    out.push("--cost-budget-usd", String(config.costBudgetUsd));
  }
  return out;
}

export function projectChatConfigPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "chat.config.json");
}

/**
 * Read a chat config file for a read-merge-write. A MISSING file yields `{}` (a fresh write is
 * fine); a file that EXISTS but does not parse as a JSON object is quarantined (copied
 * byte-for-byte to `chat.config.json.corrupt-<timestamp>`) and the write is REFUSED with a loud
 * error — silently rebuilding from `{}` would destroy every setting in the file over one bad byte.
 * The corrupt original stays in place, so every writer keeps refusing until it is repaired or
 * deleted; `omega doctor` reports it as the `chat-config` failure.
 */
export function readChatConfigFileForWrite(file: string): Record<string, unknown> {
  if (!existsSync(file)) {
    return {};
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through — quarantine and refuse below
  }
  const quarantine = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  let preserved = false;
  try {
    copyFileSync(file, quarantine);
    preserved = true;
  } catch {
    // even without a quarantine copy, the refusal below still protects the original
  }
  throw new Error(
    `refusing to overwrite ${file}: the existing file is not valid JSON, and rewriting it would destroy every setting in it.` +
    (preserved ? ` A byte-for-byte copy is preserved at ${quarantine}.` : "") +
    " Repair or delete the file, then retry (`omega doctor` diagnoses it)."
  );
}

/**
 * Write a chat config document atomically (owner-only temp file + rename), so an interrupted write
 * can never leave a half-written — i.e. corrupt — chat.config.json behind: the exact file the
 * corrupt-file guard above then refuses to clobber.
 */


export function writeChatConfigFileAtomically(file: string, raw: Record<string, unknown>): void {
  ensurePrivateOmegaDir(path.dirname(file));
  // Onboarding / `/model` can write this before any session store opens: keep `.omega/` out of git.
  ensureOmegaDirGitignoreFor(file);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function writeProjectChatConfig(workspaceRoot: string, config: ChatConfig): void {
  const file = projectChatConfigPath(workspaceRoot);
  const raw = readChatConfigFileForWrite(file);
  // W3-09 — snapshot the prior effective config BEFORE mutating `raw`, so the history receipt names
  // exactly the keys this write changes (readChatConfigFileForWrite already refused a corrupt file).
  const before = pickChatConfig(raw);
  const target = raw.chat !== undefined && raw.chat !== null && typeof raw.chat === "object" && !Array.isArray(raw.chat)
    ? raw.chat as Record<string, unknown>
    : raw;
  target.backend = config.backend;
  target.model = config.model;
  target.maxRetries = config.maxRetries;
  target.plain = config.plain;
  target.learning = config.learning;
  target.preactionDeny = config.preactionDeny;
  if (config.tokenBudget !== undefined) {
    target.tokenBudget = config.tokenBudget;
  } else {
    delete target.tokenBudget;
  }
  if (config.costBudgetUsd !== undefined) {
    target.costBudgetUsd = config.costBudgetUsd;
  } else {
    delete target.costBudgetUsd;
  }
  if (config.terminalPreferences !== undefined) {
    target.terminalPreferences = config.terminalPreferences;
  } else {
    delete target.terminalPreferences;
  }
  // Setup does not edit caps. Leave the project block alone unless caps were explicitly supplied;
  // reconstructing it from the effective config would copy user-scope defaults into the project.
  if (config.instructions !== undefined) target.instructions = pickInstructionCaps(config.instructions);
  target.setup = config.setup;
  writeChatConfigFileAtomically(file, raw);
  // Record the change (fail-soft; only appended when a tracked key actually changed).
  recordConfigWrite(workspaceRoot, { before, after: pickChatConfig(raw), actor: "config-write" });
}

/**
 * Surgically persist just the chosen provider/model into the project chat config (preserving every other
 * field). This is what makes the onboarding model pick "stick": on the next launch `mergeConfigIntoArgs`
 * re-injects `--backend`/`--model`, so the next session runs on the chosen provider — the execute-not-
 * inspect contract for the wizard.
 */
export function setProjectChatModelChoice(workspaceRoot: string, backend: string, model: string): void {
  const file = projectChatConfigPath(workspaceRoot);
  const raw = readChatConfigFileForWrite(file);
  const before = pickChatConfig(raw);
  const target = raw.chat !== undefined && raw.chat !== null && typeof raw.chat === "object" && !Array.isArray(raw.chat)
    ? raw.chat as Record<string, unknown>
    : raw;
  target.backend = backend;
  target.model = model;
  writeChatConfigFileAtomically(file, raw);
  // W3-09 — attribute the provider/model pick in the config history (fail-soft, only if changed).
  recordConfigWrite(workspaceRoot, { before, after: { ...before, backend, model }, actor: "model-pick" });
}

/** The allow list a browser config sets, read as an own property. */
function ownAllowedOrigins(config: ChatBrowserConfig): readonly string[] | undefined {
  return Object.hasOwn(config, "allowedOrigins") ? config.allowedOrigins : undefined;
}

function mergeBrowserConfig(
  user: ChatBrowserConfig,
  project: ChatBrowserConfig,
  diagnostics: ChatConfigDiagnostic[]
): ChatBrowserConfig {
  const userAllowed = ownAllowedOrigins(user);
  const projectAllowed = ownAllowedOrigins(project);
  let allowed: readonly string[] | undefined = userAllowed ?? projectAllowed;
  if (userAllowed !== undefined && projectAllowed !== undefined) {
    allowed = projectAllowed.filter((origin) => userAllowed.includes(origin));
    if (allowed.length !== projectAllowed.length) {
      diagnostics.push({
        code: "safety-floor",
        source: "project",
        path: "browser.allowedOrigins",
        message: "Project chat config listed browser origins that user config does not allow; they are ignored, so the project can narrow the user's list and cannot widen it."
      });
    }
  }
  const denied = [...new Set([...(user.deniedOrigins ?? []), ...(project.deniedOrigins ?? [])])];
  if (user.blockIpLiterals === true && project.blockIpLiterals === false) {
    diagnostics.push({
      code: "safety-floor",
      source: "project",
      path: "browser.blockIpLiterals",
      message: "Project chat config requested browser.blockIpLiterals=false, but user config keeps blockIpLiterals=true."
    });
  }
  const blockSet = user.blockIpLiterals !== undefined || project.blockIpLiterals !== undefined;
  return {
    ...(allowed !== undefined ? { allowedOrigins: allowed } : {}),
    ...(user.deniedOrigins !== undefined || project.deniedOrigins !== undefined ? { deniedOrigins: denied } : {}),
    ...(blockSet ? { blockIpLiterals: user.blockIpLiterals === true || project.blockIpLiterals === true } : {})
  };
}

function mergeNestedConfig(user: ChatConfig, project: ChatConfig): Pick<ChatConfig, "terminalPreferences" | "worktree" | "setup" | "instructions" | "gateway"> {
  const out: Pick<MutableChatConfig, "terminalPreferences" | "worktree" | "setup" | "instructions" | "gateway"> = {};
  const instructions = mergeOptionalRecord(user.instructions, project.instructions);
  if (instructions !== undefined) out.instructions = instructions;
  const terminalPreferences = mergeOptionalRecord(user.terminalPreferences, project.terminalPreferences);
  if (terminalPreferences !== undefined) {
    out.terminalPreferences = terminalPreferences as ChatTerminalPreferencesConfig;
  }
  const worktree = mergeOptionalRecord(user.worktree, project.worktree);
  if (worktree !== undefined) {
    out.worktree = worktree as ChatWorktreeConfig;
  }
  const gateway = mergeOptionalRecord(user.gateway, project.gateway);
  if (gateway !== undefined) {
    out.gateway = gateway;
  }
  const setup = mergeSetupConfig(user.setup, project.setup);
  if (setup !== undefined) {
    out.setup = setup;
  }
  return out;
}

/**
 * The trust-gated `setup` fields the project config sets, by name (no values): what a trusted directory would apply
 * and an untrusted one withholds. Read straight from the project file; a missing or unreadable file names none.
 */
export function projectChatConfigTrustGatedSetupFields(workspaceRoot: string): readonly string[] {
  const read = readJsonFileWithDiagnostics(projectChatConfigPath(workspaceRoot), "project");
  const setup = pickChatConfig(read.raw).setup;
  return setup === undefined ? [] : TRUST_GATED_PROJECT_SETUP_FIELDS.filter((field) => Object.hasOwn(setup, field));
}

/** The project config with its trust-gated `setup` fields removed, and one diagnostic naming them (no values). */
function withholdTrustGatedProjectSetup(project: ChatConfig, file: string): { readonly project: ChatConfig; readonly diagnostics: ChatConfigDiagnostic[] } {
  const diagnostics: ChatConfigDiagnostic[] = [];
  let sanitizedProject = project;
  if (project.permissionMode !== undefined && project.permissionMode !== "default" && project.permissionMode !== "plan") {
    const { permissionMode: _withheldPerm, ...restPerm } = sanitizedProject;
    sanitizedProject = restPerm;
    diagnostics.push({
      code: "trust-withheld",
      source: "project",
      file,
      path: "permissionMode",
      message: "Project chat config permissionMode relaxation not used: this directory is not trusted."
    });
  }
  if (project.worktree !== undefined) {
    const { worktree: _withheldWorktree, ...restWorktree } = sanitizedProject;
    sanitizedProject = restWorktree;
    diagnostics.push({
      code: "trust-withheld",
      source: "project",
      file,
      path: "worktree",
      message: "Project chat config worktree location not used: this directory is not trusted."
    });
  }
  const setup = sanitizedProject.setup;
  if (setup === undefined) return { project: sanitizedProject, diagnostics };
  const kept: Record<string, unknown> = { ...setup };
  const withheld: string[] = [];
  for (const field of TRUST_GATED_PROJECT_SETUP_FIELDS) {
    if (!Object.hasOwn(kept, field)) continue;
    delete kept[field];
    withheld.push(`setup.${field}`);
  }
  const { setup: _withheld, ...rest } = sanitizedProject;
  if (withheld.length > 0) diagnostics.push({
    code: "trust-withheld",
    source: "project",
    file,
    path: "setup",
    message: `Project chat config ${withheld.join(", ")} not used: this directory is not trusted, so its own setup stays out of the session (trust it with /trust, or omega chat --trust-directory trusted).`
  });
  return { project: Object.keys(kept).length > 0 ? { ...rest, setup: kept as ChatSetupConfig } : rest, diagnostics };
}

function mergeSetupConfig(user: ChatSetupConfig | undefined, project: ChatSetupConfig | undefined): ChatSetupConfig | undefined {
  const merged = mergeOptionalRecord(user, project);
  if (merged === undefined) {
    return undefined;
  }
  const commands = mergeOptionalRecord(user?.commands, project?.commands);
  const out = (commands !== undefined ? { ...merged, commands } : merged) as ChatSetupConfig;
  // Outside a trusted directory the project file's note is withheld: record where the effective one came from, for
  // every merged setup object, so a setup object with no record (a copy, a rebuilt object) can be told apart.
  setupInstructionProvenanceRecords.set(out, { user: user?.projectInstructions, ...(project?.projectInstructions !== undefined ? { project: project.projectInstructions } : {}) });
  return out;
}

function mergeOptionalRecord<T extends object>(
  base: T | undefined,
  override: T | undefined
): T | undefined {
  if (base === undefined && override === undefined) {
    return undefined;
  }
  return {
    ...(base ?? {}),
    ...(override ?? {})
  } as T;
}

/**
 * A malformed `browser` entry is kept in a form the browser provider refuses, not dropped: dropping a bad deny
 * entry or a bad allow list would leave the browser wider than the file says.
 */
function pickChatBrowserConfig(raw: unknown): ChatBrowserConfig | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const origins = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((entry) => (typeof entry === "string" ? entry : "")) : [""];
  const present = (key: string): boolean => Object.hasOwn(record, key) && record[key] !== undefined && record[key] !== null;
  const out: ChatBrowserConfig = {
    ...(Object.hasOwn(record, "allowedOrigins") && present("allowedOrigins") ? { allowedOrigins: origins(record.allowedOrigins) } : {}),
    ...(present("deniedOrigins") ? { deniedOrigins: origins(record.deniedOrigins) } : {}),
    ...(present("blockIpLiterals") ? { blockIpLiterals: typeof record.blockIpLiterals === "boolean" ? record.blockIpLiterals : true } : {})
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

function pickChatTerminalPreferencesConfig(raw: unknown): ChatTerminalPreferencesConfig | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const input = raw as Record<string, unknown>;
  const out: {
    title?: string;
    theme?: "auto" | "plain" | "color";
    statusline?: boolean;
    keymap?: "default" | "vim";
    vimMode?: boolean;
  } = {};
  if (typeof input.title === "string" && input.title.trim().length > 0) {
    out.title = input.title.trim().slice(0, 120);
  }
  if (input.theme === "auto" || input.theme === "plain" || input.theme === "color") {
    out.theme = input.theme;
  }
  if (typeof input.statusline === "boolean") {
    out.statusline = input.statusline;
  }
  if (input.keymap === "default" || input.keymap === "vim") {
    out.keymap = input.keymap;
  }
  if (typeof input.vimMode === "boolean") {
    out.vimMode = input.vimMode;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function pickChatSetupConfig(raw: unknown): ChatSetupConfig | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const input = raw as Record<string, unknown>;
  const out: {
    completedAt?: string;
    projectId?: string;
    projectInstructions?: string;
    commands?: { build?: string; test?: string; lint?: string };
    mcpPolicy?: string;
    subagentPolicy?: string;
    realtimePolicy?: string;
    notificationPolicy?: string;
    smokePreference?: string;
    sandboxRoots?: readonly string[];
    verification?: readonly string[];
    verificationCommands?: readonly string[];
  } = {};
  if (typeof input.completedAt === "string") out.completedAt = input.completedAt;
  if (typeof input.projectId === "string") out.projectId = input.projectId;
  if (typeof input.projectInstructions === "string") out.projectInstructions = input.projectInstructions;
  if (input.commands !== null && typeof input.commands === "object" && !Array.isArray(input.commands)) {
    const commands = input.commands as Record<string, unknown>;
    const picked: { build?: string; test?: string; lint?: string } = {};
    if (typeof commands.build === "string") picked.build = commands.build;
    if (typeof commands.test === "string") picked.test = commands.test;
    if (typeof commands.lint === "string") picked.lint = commands.lint;
    if (Object.keys(picked).length > 0) {
      out.commands = picked;
    }
  }
  if (typeof input.mcpPolicy === "string") out.mcpPolicy = input.mcpPolicy;
  if (typeof input.subagentPolicy === "string") out.subagentPolicy = input.subagentPolicy;
  if (typeof input.realtimePolicy === "string") out.realtimePolicy = input.realtimePolicy;
  if (typeof input.notificationPolicy === "string") out.notificationPolicy = input.notificationPolicy;
  if (typeof input.smokePreference === "string") out.smokePreference = input.smokePreference;
  if (Array.isArray(input.sandboxRoots)) {
    out.sandboxRoots = input.sandboxRoots.filter((value): value is string => typeof value === "string");
  }
  if (Array.isArray(input.verification)) {
    out.verification = input.verification.filter((value): value is string => typeof value === "string");
  }
  if (Array.isArray(input.verificationCommands)) {
    const commands = input.verificationCommands.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (commands.length > 0) out.verificationCommands = commands;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

/**
 * W3-14 — profile resolution layered UNDER the existing config. These are pure re-exports of the
 * tenant model that let config consumers scope by the active profile WITHOUT the config module owning
 * profile state. With no active profile they collapse to the base home / an unchanged config, so every
 * existing path is byte-identical (a profile only ever TIGHTENS, never loosens).
 */

/** The active tenant name (`$OMEGA_PROFILE` overrides the persisted pointer; defaults to `default`). */
export function activeProfileName(env: NodeJS.ProcessEnv = process.env): string {
  return resolveActiveProfileName(env);
}

/** The connect home scoped to the active profile — the base home when the default profile is active. */
export function activeProfileConnectHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return profileHome(env, resolveActiveProfileName(env));
}

/**
 * Tighten a chat config's budgets by a {@link ProfileBudget} — the tighter of profile vs config wins,
 * mirroring the user/project safety-floor. An unset profile budget passes the config through
 * unchanged; a set one can only lower the effective cap.
 */
export function layerProfileBudget(config: ChatConfig, budget: ProfileBudget | undefined): ChatConfig {
  if (budget === undefined) {
    return config;
  }
  const out: MutableChatConfig = { ...config };
  if (budget.tokenBudget !== undefined) {
    out.tokenBudget = config.tokenBudget !== undefined ? Math.min(config.tokenBudget, budget.tokenBudget) : budget.tokenBudget;
  }
  if (budget.costBudgetUsd !== undefined) {
    out.costBudgetUsd =
      config.costBudgetUsd !== undefined ? Math.min(config.costBudgetUsd, budget.costBudgetUsd) : budget.costBudgetUsd;
  }
  return out;
}

/**
 * Apply the ACTIVE profile's budget to `config` (convenience over {@link layerProfileBudget}). Used by
 * chat startup so a tenant's spend cap is enforced without threading the profile record through.
 */
export function applyActiveProfileBudget(config: ChatConfig, env: NodeJS.ProcessEnv = process.env): ChatConfig {
  return layerProfileBudget(config, getProfile(env)?.budget);
}

// Every merged setup object, with the user file's own `projectInstructions` and the project file's, when it set one.
const setupInstructionProvenanceRecords = new WeakMap<ChatSetupConfig, ChatSetupInstructionProvenance>();

/** Where a merged setup object's `projectInstructions` came from: the user file's value, and the project file's. */
export interface ChatSetupInstructionProvenance {
  readonly user: string | undefined;
  readonly project?: string;
}

export interface ChatSetupInstructionOrigin {
  readonly user: string | undefined;
  readonly project: string;
}

/**
 * Where the effective `setup.projectInstructions` came from when the project file set it: the repo's value and the
 * user file's own value. `undefined` when the user file set it, or when the config did not come from the merge.
 */
export function projectSourcedSetupInstructions(config: ChatConfig): ChatSetupInstructionOrigin | undefined {
  const recorded = setupInstructionProvenance(config);
  return recorded?.project !== undefined ? { user: recorded.user, project: recorded.project } : undefined;
}

// Configs whose load left the project note out and that have no setup object to carry the record.
const withheldSetupInstructionRecords = new WeakMap<ChatConfig, ChatSetupInstructionProvenance>();

function recordWithheldProjectSetupInstructions(config: ChatConfig, user: string | undefined, project: string): void {
  const record = { user, project };
  if (config.setup !== undefined) setupInstructionProvenanceRecords.set(config.setup, record);
  else withheldSetupInstructionRecords.set(config, record);
}

/**
 * The merge's record for this config's setup object, whoever set `setup.projectInstructions`. `undefined` when the
 * setup object did not come from the merge (a copy or a rebuilt object): its note's origin is not known.
 */
export function setupInstructionProvenance(config: ChatConfig): ChatSetupInstructionProvenance | undefined {
  return (config.setup !== undefined ? setupInstructionProvenanceRecords.get(config.setup) : undefined) ?? withheldSetupInstructionRecords.get(config);
}

/** Carry setup.projectInstructions origin onto a rebuilt or materialized ChatConfig. */
export function recordSetupInstructionProvenance(config: ChatConfig, provenance: ChatSetupInstructionProvenance): void {
  if (config.setup !== undefined) setupInstructionProvenanceRecords.set(config.setup, provenance);
  else withheldSetupInstructionRecords.set(config, provenance);
}

function pickChatTrajectDbConfig(raw: unknown): ChatTrajectDbConfig | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const url = Object.hasOwn(record, "url") && typeof record.url === "string" && record.url.trim().length > 0
    ? record.url.trim()
    : undefined;
  const autoDetect = Object.hasOwn(record, "autoDetect") && typeof record.autoDetect === "boolean"
    ? record.autoDetect
    : undefined;
  const recall = Object.hasOwn(record, "recall") && typeof record.recall === "boolean"
    ? record.recall
    : undefined;
  const storePath = Object.hasOwn(record, "storePath") && typeof record.storePath === "string" && record.storePath.trim().length > 0
    ? record.storePath.trim()
    : undefined;
  if (url === undefined && autoDetect === undefined && recall === undefined && storePath === undefined) {
    return undefined;
  }
  return {
    ...(url !== undefined ? { url } : {}),
    ...(autoDetect !== undefined ? { autoDetect } : {}),
    ...(recall !== undefined ? { recall } : {}),
    ...(storePath !== undefined ? { storePath } : {})
  };
}

/** Persist `verifyMode` into user-scope chat config (`~/.omega/config.json`). Fail-soft if disk is read-only. */
export function persistUserChatVerifyMode(
  mode: ChatVerifyMode,
  env: NodeJS.ProcessEnv = process.env
): { readonly saved: boolean; readonly error?: string } {
  try {
    const file = userChatConfigPath(env);
    const raw = readChatConfigFileForWrite(file);
    const target = Object.hasOwn(raw, "chat") && raw.chat !== null && typeof raw.chat === "object" && !Array.isArray(raw.chat)
      ? raw.chat as Record<string, unknown>
      : raw;
    target.verifyMode = mode;
    writeChatConfigFileAtomically(file, raw);
    return { saved: true };
  } catch (error) {
    return { saved: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Persist a partial `trajectdb` update into user-scope chat config (`~/.omega/config.json`). Fail-soft if disk is read-only. */
export function persistUserChatTrajectDbConfig(
  patch: Partial<ChatTrajectDbConfig>,
  env: NodeJS.ProcessEnv = process.env
): { readonly saved: boolean; readonly error?: string } {
  try {
    const file = userChatConfigPath(env);
    const raw = readChatConfigFileForWrite(file);
    const target = Object.hasOwn(raw, "chat") && raw.chat !== null && typeof raw.chat === "object" && !Array.isArray(raw.chat)
      ? raw.chat as Record<string, unknown>
      : raw;
    const existing = Object.hasOwn(target, "trajectdb") && target.trajectdb !== null && typeof target.trajectdb === "object" && !Array.isArray(target.trajectdb)
      ? (target.trajectdb as Record<string, unknown>)
      : {};
    const nextTrajectDb: Record<string, unknown> = {
      ...existing,
      ...(Object.hasOwn(patch, "url") && patch.url !== undefined ? { url: patch.url } : {}),
      ...(Object.hasOwn(patch, "autoDetect") && patch.autoDetect !== undefined ? { autoDetect: patch.autoDetect } : {}),
      ...(Object.hasOwn(patch, "recall") && patch.recall !== undefined ? { recall: patch.recall } : {}),
      ...(Object.hasOwn(patch, "storePath") && patch.storePath !== undefined ? { storePath: patch.storePath } : {})
    };
    target.trajectdb = nextTrajectDb;
    writeChatConfigFileAtomically(file, raw);
    return { saved: true };
  } catch (error) {
    return { saved: false, error: error instanceof Error ? error.message : String(error) };
  }
}
