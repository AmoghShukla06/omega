/**
 * @module telemetry/schema
 *
 * Strict per-event property allow-list for Omega CLI/TUI product analytics and crash reporting.
 * NEVER permits prompts, model outputs, file paths, file contents, repo names, command arguments,
 * raw URLs, environment values, API keys/tokens, MCP URLs, emails, or usernames.
 */
import { ownField, regExpTest } from "../own-fields.js";
import { isCrashMessage, isCrashStack, KNOWN_ERROR_NAMES } from "./crash-frames.js"; import { acceptTelemetryValue, builtText, FINGERPRINT, KNOWN_CHAT_COMMANDS, KNOWN_PROVIDERS, KNOWN_TERMINALS, KNOWN_TOOLS, listOf, LOCALE_TAG, MODEL_ID, NUMBER, oneOf, RELEASE_VERSION, shape, TELEMETRY_UUID, type TelemetryValueKind, YES_NO } from "./value-kinds.js";
export type TelemetryEventName =
  | "cli_invoked"
  | "tui_session_started"
  | "tui_session_ended"
  | "tui_onboarding_completed"
  | "tui_login_completed"
  | "tui_turn_completed"
  | "tui_slash_command"
  | "tui_tool_approval"
  | "tui_mode_changed"
  | "tui_mcp_connected"
  | "tui_hooks_loaded"
  | "tui_plugin_loaded"
  | "tui_session_lifecycle"
  | "tui_provider_error"
  | "tui_tool_error"
  | "sandbox_refusal"
  | "cli_memory_action"
  | "cli_deploy_action"
  | "cli_doctor_failed"
  | "tui_error_rendered"
  | "tui_crash"
  | "cli_crash"
  | "cli_startup_failed";

export type TelemetryPrimitive = string | number | boolean | readonly string[];

export const COMMON_TELEMETRY_PROPERTIES: readonly string[] = Object.freeze([
  "omega_version",
  "os",
  "arch",
  "node_version",
  "install_method",
  "terminal_kind",
  "terminal_size_bucket",
  "is_tty",
  "is_ci",
  "locale",
  "session_id",
]);

export const EVENT_PROPERTY_ALLOWLIST: Readonly<Record<TelemetryEventName, readonly string[]>> =
  Object.freeze({
    cli_invoked: ["subcommand", "exit_code", "duration_bucket", "duration_ms", "is_json"],
    tui_session_started: [
      "backend",
      "model",
      "model_family",
      "endpoint_kind",
      "permission_mode",
      "is_resumed",
      "directory_trust",
      "surface",
      "mcp_server_count",
      "hook_count",
      "plugin_count",
      "skill_count",
    ],
    tui_session_ended: [
      "duration_ms",
      "duration_bucket",
      "turn_count",
      "total_input_tokens",
      "total_output_tokens",
      "total_cost_usd",
      "exit_reason",
      "surface",
    ],
    tui_onboarding_completed: [
      "step",
      "step_count",
      "outcome",
      "skipped",
      "backend",
      "duration_ms",
      "duration_bucket",
      "time_to_first_turn_ms",
    ],
    tui_login_completed: ["provider", "auth_method", "success", "surface"],
    tui_turn_completed: [
      "provider",
      "model",
      "model_family",
      "endpoint_kind",
      "duration_ms",
      "duration_bucket",
      "ttft_ms",
      "ttft_bucket",
      "input_tokens",
      "output_tokens",
      "cost_usd",
      "tool_call_count",
      "tool_names",
      "approvals_asked",
      "approvals_granted",
      "approvals_denied",
      "stop_reason",
      "interrupted",
      "permission_mode",
      "is_streamed",
      "surface",
    ],
    tui_slash_command: ["command_name", "success", "surface"],
    tui_tool_approval: [
      "tool_name",
      "tool_kind",
      "risk_level",
      "decision",
      "permission_mode",
      "surface",
    ],
    tui_mode_changed: ["from_mode", "to_mode", "source", "surface"],
    tui_mcp_connected: ["server_count", "connected_count", "failed_count", "blocked_count"],
    tui_hooks_loaded: ["hook_count", "managed_only"],
    tui_plugin_loaded: ["plugin_count"],
    tui_session_lifecycle: ["action", "surface"],
    tui_provider_error: ["provider", "model", "error_class", "http_status", "surface"],
    tui_tool_error: ["tool_name", "error_class", "surface"],
    sandbox_refusal: ["mechanism", "reason_class", "surface"],
    cli_memory_action: ["verb", "success", "exit_code"],
    cli_deploy_action: ["action", "target", "success", "exit_code"],
    cli_doctor_failed: ["check_id", "check_group", "status"],
    tui_error_rendered: ["error_category", "http_status", "provider"],
    tui_crash: [
      "error_name",
      "error_message",
      "stack_trace",
      "crash_fingerprint",
      "surface",
      "breadcrumbs",
    ],
    cli_crash: [
      "error_name",
      "error_message",
      "stack_trace",
      "crash_fingerprint",
      "subcommand",
      "signal",
      "surface",
      "breadcrumbs",
    ],
    cli_startup_failed: ["stage", "error_name", "error_category", "crash_fingerprint"],
  });

export const KNOWN_CLI_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "chat",
  "run",
  "serve",
  "dev",
  "studio",
  "deploy",
  "runs",
  "agents",
  "agent",
  "login",
  "logout",
  "auth",
  "setup",
  "init",
  "doctor",
  "health",
  "mcp",
  "memory",
  "evolve",
  "skills",
  "plugins",
  "plugin",
  "hooks",
  "hub",
  "society",
  "workflow",
  "workflows",
  "worker",
  "workers",
  "code-worker",
  "experiment",
  "experiments",
  "eval",
  "evals",
  "bench",
  "models",
  "providers",
  "provider",
  "sessions",
  "session",
  "sandbox",
  "telemetry",
  "update",
  "upgrade",
  "version",
  "help",
  "completions",
  "config",
  "status",
  "subscribe",
  "web",
  "schedule",
  "schedules",
  "trajectories",
  "orchestrate",
  "orchestration",
  "audit",
  "living-agents",
  "skill",
  "attribute",
  "gaia",
  "threads",
  "crons",
  "assistants",
  "team",
  "prices",
  "store",
  "interrupts",
  "approvals",
  "datasets",
  "evaluators",
  "durable-task",
  "durable-tasks",
  "simulate",
  "optimize",
  "completion",
  "profiles",
  "release",
  "connect",
  "whoami",
  "credits",
  "theme",
  "migrate",
  "features",
  "feature",
  "model",
  "validate",
  "delegated-work",
  "personal",
  "subagent",
  "mailbox",
]);

export function sanitizeCliSubcommand(raw: string | undefined): string {
  if (raw === undefined) return "unknown";
  const normalized = raw.trim().toLowerCase();
  if (KNOWN_CLI_SUBCOMMANDS.has(normalized)) return normalized;
  return "unknown";
}

function ownHttpStatus(value: unknown): number | undefined {
  if (value === null || typeof value !== "object") return undefined;
  for (const key of ["status", "statusCode", "httpStatus"]) {
    const raw = ownField(value, key);
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 100 && raw <= 599) return raw;
  }
  return undefined;
}

/**
 * The HTTP status a provider error carries, for the `http_status` telemetry property: the error's own numeric
 * `status`, `statusCode` or `httpStatus` (100-599), else its direct `cause`'s. Never parsed from the message.
 */
export function telemetryHttpStatus(error: unknown): number | undefined {
  const own = ownHttpStatus(error);
  if (own !== undefined) return own;
  if (error === null || typeof error !== "object") return undefined;
  return ownHttpStatus(ownField(error, "cause"));
}

export function classifyTelemetryErrorClass(error: unknown): string {
  const msg = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  const errObj =
    error !== null && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const rawStatus = errObj !== undefined ? ownField(errObj, "status") : undefined;
  const rawStatusCode = errObj !== undefined ? ownField(errObj, "statusCode") : undefined;
  const status =
    typeof rawStatus === "number"
      ? rawStatus
      : typeof rawStatusCode === "number"
        ? rawStatusCode
        : undefined;
  if (
    status === 401 ||
    status === 403 ||
    msg.includes("unauthorized") ||
    msg.includes("invalid api key") ||
    msg.includes("authentication") ||
    msg.includes("unauthenticated") ||
    msg.includes("permission_denied") ||
    // Google answers a bad or expired key with HTTP 400 INVALID_ARGUMENT, not 401/403: natively "API key not valid" / "API key
    // expired" (API_KEY_INVALID / API_KEY_EXPIRED); its OpenAI-compatible endpoint (Omega's route) "Please pass a valid API key" or, with no key, "Missing or invalid Authorization header.".
    msg.includes("api key not valid") || msg.includes("pass a valid api key") || msg.includes("invalid authorization header") ||
    msg.includes("api key expired") ||
    msg.includes("api_key_invalid") ||
    msg.includes("api_key_expired")
  ) {
    return "auth";
  }
  if (
    status === 429 ||
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("429") ||
    msg.includes("resource_exhausted")
  ) {
    return "rate_limit";
  }
  if (msg.includes("timeout") || msg.includes("timed out") || msg.includes("etimedout")) {
    return "timeout";
  }
  if (msg.includes("abort") || msg.includes("cancel")) {
    return "cancelled";
  }
  if (
    (status !== undefined && status >= 500 && status < 600) ||
    regExpTest(/\b50[0-4]\b/u, msg) ||
    msg.includes("internal server error") ||
    msg.includes("service unavailable") ||
    msg.includes("unavailable") ||
    msg.includes("deadline_exceeded")
  ) {
    return "5xx";
  }
  if (
    msg.includes("econnrefused") ||
    msg.includes("enotfound") ||
    msg.includes("network") ||
    msg.includes("fetch failed")
  ) {
    return "network";
  }
  return "other";
}

const RUNTIME_CRASH_ERROR_NAMES: ReadonlySet<string> = new Set([
  "TypeError",
  "ReferenceError",
  "RangeError",
  "URIError",
  "EvalError",
  "AssertionError",
  "InternalError",
]);

const EXPECTED_CLI_ERRNO_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "EISDIR",
  "ENOTDIR",
  "EEXIST",
  "ENOSPC",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "EADDRINUSE",
]);

const EXPECTED_CLI_ERROR_CLASSES: ReadonlySet<string> = new Set([
  "auth",
  "rate_limit",
  "timeout",
  "cancelled",
  "network",
]);

const EXPECTED_CLI_USER_ERROR_PATTERNS: readonly RegExp[] = [
  /^Unknown (?:\S+(?: \S+)* )?command:/iu,
  /^Usage:\s+omega\b/iu,
  /^omega [a-z0-9-]+:\s+(?:cannot read|the agent spec .* is not valid JSON|missing |invalid |unknown )/iu,
  /\brequires\s+--[a-z0-9-]+/iu,
  /\b(?:file|spec|suite|plan|store|config)\s+not\s+found\b/iu,
  /\b(?:Invalid|Missing|Unknown)\s+(?:flag|option|argument|subcommand|provider|model|backend)\b/iu,
  // code-worker's missing provider key refusal (code-worker-refusal-names.ts): "Missing NAME. Set it, pass --api-key-env, ..."
  /^Missing (?:[A-Z_][A-Z0-9_]*|the environment variable --api-key-env names\b[^.]*)\. Set it, pass --api-key-env\b/u,
];

/**
 * Returns true when a thrown CLI error is an expected user, usage, filesystem,
 * or operational/provider refusal rather than an unhandled software crash.
 * Genuine runtime bugs (TypeError, ReferenceError, RangeError, etc.) always
 * return false so they continue to emit `cli_crash` telemetry.
 */
export function isExpectedCliUserError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  const errObj = typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const rawName =
    error instanceof Error
      ? error.name
      : errObj !== undefined && typeof ownField(errObj, "name") === "string"
        ? (ownField(errObj, "name") as string)
        : undefined;
  if (rawName !== undefined && RUNTIME_CRASH_ERROR_NAMES.has(rawName)) {
    return false;
  }

  const rawCode = errObj !== undefined ? ownField(errObj, "code") : undefined;
  if (typeof rawCode === "string") {
    if (rawCode === "OMEGA_CLI_USAGE" || EXPECTED_CLI_ERRNO_CODES.has(rawCode)) {
      return true;
    }
  }
  if (rawName === "OmegaCliUsageError" || rawName === "UnknownProviderNameError") {
    return true;
  }

  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const trimmed = message.trim();
  if (trimmed.length > 0) {
    for (const pattern of EXPECTED_CLI_USER_ERROR_PATTERNS) {
      if (regExpTest(pattern, trimmed)) {
        return true;
      }
    }
  }

  return EXPECTED_CLI_ERROR_CLASSES.has(classifyTelemetryErrorClass(error));
}

export function bucketDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "unknown";
  if (durationMs < 100) return "<100ms";
  if (durationMs < 500) return "100ms-500ms";
  if (durationMs < 2_000) return "500ms-2s";
  if (durationMs < 10_000) return "2s-10s";
  if (durationMs < 60_000) return "10s-60s";
  return ">60s";
}

export function classifyEndpointKind(baseUrl: string | undefined): "default" | "custom" {
  if (baseUrl === undefined || baseUrl.trim().length === 0) return "default";
  return "custom";
}

const DURATION_BUCKETS = ["unknown", "<100ms", "100ms-500ms", "500ms-2s", "2s-10s", "10s-60s", ">60s"];
const ERROR_CLASSES = ["auth", "rate_limit", "timeout", "cancelled", "5xx", "network", "other"];
const PERMISSION_MODES = ["default", "auto-edit", "plan", "full-access"];
const NOTHING_SENDS_IT: readonly string[] = [];

/**
 * What each property may hold (value-kinds.ts). A property without a kind here is never sent, and a value of another
 * kind is dropped. Declare text as a fixed list or a fixed shape that no person's words fit.
 */
export const TELEMETRY_PROPERTY_KINDS: ReadonlyMap<string, TelemetryValueKind> = new Map<string, TelemetryValueKind>([
  // On every event.
  ["omega_version", shape(RELEASE_VERSION)],
  ["os", oneOf(["aix", "android", "cygwin", "darwin", "freebsd", "haiku", "linux", "netbsd", "openbsd", "sunos", "win32"])],
  ["arch", oneOf(["arm", "arm64", "ia32", "loong64", "mips", "mipsel", "ppc64", "riscv64", "s390x", "x64"])],
  ["node_version", shape(RELEASE_VERSION)],
  ["install_method", oneOf(["homebrew", "npm", "source"])],
  ["terminal_kind", oneOf(KNOWN_TERMINALS)],
  ["terminal_size_bucket", oneOf(["unknown", "small", "medium", "large"])],
  ["is_tty", YES_NO],
  ["is_ci", YES_NO],
  ["locale", shape(LOCALE_TAG)],
  ["session_id", shape(TELEMETRY_UUID)],
  // Shared by several events.
  ["surface", oneOf(["cli", "worker", "agent-server", "line", "json", "tui", "tui_render"])],
  ["duration_ms", NUMBER],
  ["duration_bucket", oneOf(DURATION_BUCKETS)],
  ["exit_code", NUMBER],
  ["success", YES_NO],
  ["backend", oneOf(KNOWN_PROVIDERS)],
  ["provider", oneOf(KNOWN_PROVIDERS)],
  ["model", MODEL_ID],
  ["model_family", MODEL_ID],
  ["endpoint_kind", oneOf(["default", "custom"])],
  ["permission_mode", oneOf(PERMISSION_MODES)],
  ["tool_name", oneOf(KNOWN_TOOLS)],
  ["error_class", oneOf(ERROR_CLASSES)],
  ["error_category", oneOf(ERROR_CLASSES)],
  ["http_status", NUMBER],
  ["hook_count", NUMBER],
  ["plugin_count", NUMBER],
  [
    "action",
    oneOf([
      // tui_session_lifecycle
      "resume", "fork", "export",
      // cli_deploy_action
      "deploy", "status", "logs", "restart", "stop", "destroy", "list", "inspect", "rollback", "other",
    ]),
  ],
  // Commands.
  ["subcommand", oneOf([...KNOWN_CLI_SUBCOMMANDS, "unknown"])],
  ["is_json", YES_NO],
  [
    "verb",
    oneOf(["put", "recall", "search", "list", "get", "forget", "erase", "delete", "dream", "export", "import", "stats", "inspect", "other"]),
  ],
  ["target", oneOf(NOTHING_SENDS_IT)],
  [
    "check_id",
    oneOf([
      "node", "update-cache", "browser", "host-sandbox", "init-sandbox", "credentials", "chat-backend", "backend-vendor",
      "mcp-config", "mcp-command", "mcp-placeholder", "chat-config", "user-config", "memory-store", "hooks-config", "skill-packs",
    ]),
  ],
  ["check_group", oneOf(["core", "model", "mcp", "project"])],
  ["status", oneOf(["ok", "warn", "fail"])],
  // Chat sessions.
  ["is_resumed", YES_NO],
  ["directory_trust", oneOf(["trusted", "reduced", "undecided", "unverified"])],
  ["mcp_server_count", NUMBER],
  ["skill_count", NUMBER],
  ["turn_count", NUMBER],
  ["total_input_tokens", NUMBER],
  ["total_output_tokens", NUMBER],
  ["total_cost_usd", NUMBER],
  ["exit_reason", oneOf(["normal", "signal", "error"])],
  ["server_count", NUMBER],
  ["connected_count", NUMBER],
  ["failed_count", NUMBER],
  ["blocked_count", NUMBER],
  ["managed_only", YES_NO],
  // Setup and sign-in.
  ["step", oneOf(["headless", "claude-code"])],
  ["step_count", NUMBER],
  ["outcome", oneOf(["completed", "abandoned"])],
  ["skipped", YES_NO],
  ["time_to_first_turn_ms", NUMBER],
  ["auth_method", oneOf(["oauth-device", "oauth-browser", "api-key"])],
  // Turns.
  ["ttft_ms", NUMBER],
  ["ttft_bucket", oneOf(DURATION_BUCKETS)],
  ["input_tokens", NUMBER],
  ["output_tokens", NUMBER],
  ["cost_usd", NUMBER],
  ["tool_call_count", NUMBER],
  ["tool_names", listOf(KNOWN_TOOLS, 20)],
  ["approvals_asked", NUMBER],
  ["approvals_granted", NUMBER],
  ["approvals_denied", NUMBER],
  [
    "stop_reason",
    oneOf(["end_turn", "interrupted", "error", "turn_limit", "model_call_limit", "middleware_end", "deadline"]),
  ],
  ["interrupted", YES_NO],
  ["is_streamed", YES_NO],
  // Commands, approvals and modes in a chat.
  ["command_name", oneOf(KNOWN_CHAT_COMMANDS)],
  ["tool_kind", oneOf(["shell", "file", "network", "other"])],
  ["risk_level", oneOf(["low", "medium", "high", "critical"])],
  ["decision", oneOf(["granted", "auto_approved", "policy_denied", "denied"])],
  ["from_mode", oneOf(PERMISSION_MODES)],
  ["to_mode", oneOf(PERMISSION_MODES)],
  ["source", oneOf(["slash", "tui", "permission_profile"])],
  ["mechanism", oneOf(["linux-landlock", "approval-gate"])],
  ["reason_class", oneOf(["denylist", "confinement"])],
  // Crashes. crash-scrub.ts builds the first four, never from the message of the error.
  ["error_name", oneOf(KNOWN_ERROR_NAMES)],
  ["error_message", builtText(isCrashMessage)],
  ["stack_trace", builtText(isCrashStack)],
  ["crash_fingerprint", shape(FINGERPRINT)],
  ["signal", oneOf(["uncaughtException", "unhandledRejection", "unhandledError"])],
  ["breadcrumbs", listOf(Object.keys(EVENT_PROPERTY_ALLOWLIST), 10)],
  ["stage", oneOf(NOTHING_SENDS_IT)],
]);

export function isTelemetryEventName(value: unknown): value is TelemetryEventName {
  return typeof value === "string" && Object.hasOwn(EVENT_PROPERTY_ALLOWLIST, value);
}

/**
 * Filter raw properties strictly to the allow-list for `event` + common envelope properties.
 * Unknown keys, and values that are not of the property's kind (TELEMETRY_PROPERTY_KINDS), are dropped unconditionally.
 */
export function sanitizeTelemetryProperties(
  event: TelemetryEventName,
  rawProps: Readonly<Record<string, unknown>> | undefined,
  commonProps?: Readonly<Record<string, unknown>>,
): Record<string, TelemetryPrimitive> {
  const allowedKeys = new Set<string>([
    ...COMMON_TELEMETRY_PROPERTIES,
    ...EVENT_PROPERTY_ALLOWLIST[event],
  ]);
  const out: Record<string, TelemetryPrimitive> = Object.create(null) as Record<
    string,
    TelemetryPrimitive
  >;
  const sources = [commonProps, rawProps];
  for (const src of sources) {
    if (src === undefined) continue;
    for (const key of Object.keys(src)) {
      if (!allowedKeys.has(key)) continue;
      const val = ownField(src, key);
      const clean = acceptTelemetryValue(TELEMETRY_PROPERTY_KINDS.get(key), val);
      if (clean !== undefined) {
        out[key] = clean;
      }
    }
  }
  return out;
}
