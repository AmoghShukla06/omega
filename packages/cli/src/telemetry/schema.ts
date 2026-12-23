/**
 * @module telemetry/schema
 *
 * Strict per-event property allow-list for Omega CLI/TUI product analytics and crash reporting.
 * NEVER permits prompts, model outputs, file paths, file contents, repo names, command arguments,
 * raw URLs, environment values, API keys/tokens, MCP URLs, emails, or usernames.
 */
import { ownField, regExpTest } from "../own-fields.js";
import { isUserAgentSpecRefusal } from "./agent-spec-refusal.js";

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
  /^A2A public origin must be an absolute HTTPS origin\b/u, // omega serve's invalid A2A public origin refusal (front-server.ts)
];

/**
 * Returns true when a thrown CLI error is an expected user, usage, filesystem, or operational/provider
 * refusal rather than an unhandled software crash. Genuine runtime bugs (TypeError, ReferenceError,
 * RangeError, etc.) always return false so they continue to emit `cli_crash` telemetry.
 * `command` is the first word after `omega`: it decides whether a refused agent spec was the user's.
 */
export function isExpectedCliUserError(error: unknown, command?: string): boolean {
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
  const specRefusal = isUserAgentSpecRefusal(error, command);
  if (specRefusal !== undefined) return specRefusal;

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

const MAX_STRING_LEN = 200;
const MAX_STACK_LEN = 4_096;
const MAX_BREADCRUMBS = 10;
const MAX_TOOL_NAMES = 20;

const URL_LIKE_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const LOCAL_PATH_PATTERN = /^(?:\/[A-Za-z0-9._-]+\/|~\/|[A-Za-z]:\\)/u;
const SECRET_PREFIX_PATTERN =
  /(?:^|[\s=:"'])(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|phc_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/u;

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

function sanitizeAllowedValue(key: string, value: unknown): TelemetryPrimitive | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (key === "breadcrumbs" && Array.isArray(value)) {
    const clean: string[] = [];
    for (const item of value) {
      if (clean.length >= MAX_BREADCRUMBS) break;
      if (typeof item === "string" && regExpTest(/^[a-z0-9_.:/-]{1,64}$/iu, item.trim())) {
        clean.push(item.trim());
      }
    }
    return clean;
  }
  if (key === "tool_names" && Array.isArray(value)) {
    const clean: string[] = [];
    for (const item of value) {
      if (clean.length >= MAX_TOOL_NAMES) break;
      if (typeof item === "string" && regExpTest(/^[a-z0-9_.:-]{1,64}$/iu, item.trim())) {
        clean.push(item.trim());
      }
    }
    return clean;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (key === "stack_trace" || key === "error_message") {
    return trimmed.slice(0, key === "stack_trace" ? MAX_STACK_LEN : 320);
  }
  // Never emit raw URLs, local filesystem paths, or secret-shaped tokens in regular fields.
  if (
    regExpTest(URL_LIKE_PATTERN, trimmed) ||
    regExpTest(LOCAL_PATH_PATTERN, trimmed) ||
    regExpTest(SECRET_PREFIX_PATTERN, trimmed)
  ) {
    return undefined;
  }
  return trimmed.slice(0, MAX_STRING_LEN);
}

/**
 * Filter raw properties strictly to the allow-list for `event` + common envelope properties.
 * Unknown keys, raw paths, URLs, secrets, and non-primitive payloads are dropped unconditionally.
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
      const clean = sanitizeAllowedValue(key, val);
      if (clean !== undefined) {
        out[key] = clean;
      }
    }
  }
  return out;
}
