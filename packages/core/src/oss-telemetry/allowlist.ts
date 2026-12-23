import { crashErrorName } from "./crash-frames.js";
import { cleanExceptionProperties, scrubTelemetryString, type OssTelemetryScrubOptions } from "./scrub.js";

/** Open-Source Omega surface emitting anonymous product or crash telemetry. */
export type OssTelemetrySurface =
  | "studio"
  | "studio-ui"
  | "agent-server"
  | "sdk-ts"
  | "sdk-python"
  | "vscode";

/** Exhaustive allow-listed OSS product analytics and crash event names. */
export type OssTelemetryEventName =
  | "studio_opened"
  | "studio_view_changed"
  | "studio_run_inspected"
  | "studio_trace_forked"
  | "studio_feature_used"
  | "studio_server_started"
  | "studio_server_stopped"
  | "server_started"
  | "server_stopped"
  | "sdk_initialized"
  | "sdk_run_completed"
  | "vscode_activated"
  | "vscode_command_used"
  | "$exception";

/** Primitive property value types permitted on allow-listed telemetry events. */
export type OssTelemetryPrimitive = string | number | boolean;

/** Common anonymous runtime envelope fields permitted on every event. */
export const COMMON_ENVELOPE_PROPERTIES: ReadonlySet<string> = new Set([
  "surface",
  "omega_version",
  "runtime",
  "runtime_version",
  "os_platform",
  "os_arch",
  "sdk_language"
]);

/**
 * Strict per-event property allow-list.
 * Any event not present here is dropped; any property key not listed for the event is stripped.
 */
export const OSS_TELEMETRY_EVENT_ALLOWLIST: ReadonlyMap<OssTelemetryEventName, ReadonlySet<string>> = new Map<
  OssTelemetryEventName,
  ReadonlySet<string>
>([
  ["studio_opened", new Set(["server_mode", "embedded", "theme", "entry_count_bucket"])],
  ["studio_view_changed", new Set(["from_view", "to_view"])],
  ["studio_run_inspected", new Set(["inspect_kind", "run_status"])],
  ["studio_trace_forked", new Set(["fork_kind", "has_patch", "has_breakpoints", "outcome"])],
  ["studio_feature_used", new Set(["feature", "action"])],
  ["studio_server_started", new Set(["server_mode", "store_kind", "entry_count", "has_worker", "has_embedders"])],
  ["studio_server_stopped", new Set(["server_mode", "uptime_ms"])],
  [
    "server_started",
    new Set([
      "mode",
      "studio_enabled",
      "mcp_enabled",
      "a2a_enabled",
      "langgraph_enabled",
      "channel_count",
      "mount_count",
      "entry_count",
      "adapter_count",
      "auth_enabled",
      "store_kind"
    ])
  ],
  ["server_stopped", new Set(["mode", "uptime_ms", "graceful"])],
  ["sdk_initialized", new Set(["sdk_client", "has_custom_fetch", "has_hooks", "has_custom_headers", "has_connect_timeout"])],
  ["sdk_run_completed", new Set(["sdk_client", "operation", "outcome", "duration_ms", "error_class"])],
  ["vscode_activated", new Set(["acp_mode", "has_custom_command", "has_workspace"])],
  ["vscode_command_used", new Set(["command", "outcome"])],
  [
    "$exception",
    new Set([
      "$exception_type",
      "$exception_message",
      "$exception_stack_trace_raw",
      "$exception_fingerprint",
      "$exception_handled",
      "component",
      "operation",
      "error_code"
    ])
  ]
]);

/** Type guard checking if an event name is explicitly allow-listed. */
export function isAllowedOssTelemetryEvent(event: string): event is OssTelemetryEventName {
  return OSS_TELEMETRY_EVENT_ALLOWLIST.has(event as OssTelemetryEventName);
}

const MAX_SHORT_STRING_LENGTH = 120;

/**
 * Filter and scrub an event payload strictly against the per-event property allow-list.
 * Returns `undefined` when the event name is not allow-listed.
 */
export function sanitizeOssTelemetryProperties(
  event: string,
  rawProperties: Readonly<Record<string, unknown>> | undefined,
  envelope: Readonly<Record<string, OssTelemetryPrimitive | undefined>>,
  scrubOptions?: OssTelemetryScrubOptions
): Record<string, OssTelemetryPrimitive> | undefined {
  if (!isAllowedOssTelemetryEvent(event)) return undefined;
  const allowedKeys = OSS_TELEMETRY_EVENT_ALLOWLIST.get(event)!;
  const result = Object.create(null) as Record<string, OssTelemetryPrimitive>;

  const assignSafe = (key: string, value: unknown): void => {
    if (typeof value === "boolean") {
      result[key] = value;
      return;
    }
    if (typeof value === "number") {
      if (Number.isFinite(value)) result[key] = value;
      return;
    }
    if (typeof value === "string") {
      if (key === "error_class") {
        result[key] = crashErrorName(value);
      } else {
        result[key] = scrubTelemetryString(value, { ...scrubOptions, maxLength: MAX_SHORT_STRING_LENGTH });
      }
    }
  };

  for (const key of COMMON_ENVELOPE_PROPERTIES) {
    if (Object.hasOwn(envelope, key)) {
      const value = envelope[key];
      if (value !== undefined) assignSafe(key, value);
    }
  }

  if (event === "$exception") {
    Object.assign(result, cleanExceptionProperties(String(result.surface ?? "unknown"), rawProperties ?? {}));
  } else if (rawProperties !== undefined && rawProperties !== null && typeof rawProperties === "object") {
    for (const key of allowedKeys) {
      if (Object.hasOwn(rawProperties, key)) {
        assignSafe(key, rawProperties[key]);
      }
    }
  }

  const out: Record<string, OssTelemetryPrimitive> = {};
  for (const key of Object.keys(result)) {
    out[key] = result[key]!;
  }
  return out;
}
