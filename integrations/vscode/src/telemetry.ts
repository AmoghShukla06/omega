import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { VsCodeApi } from "./vscode-types.js";

export type VsCodeTelemetryEventName = "vscode_activated" | "vscode_command_used" | "$exception";
export type VsCodeTelemetryPrimitive = string | number | boolean;

export type VsCodeTelemetryFetch = (input: string, init: RequestInit) => Promise<{ readonly ok: boolean; readonly status: number }>;

export interface VsCodeTelemetryOptions {
  readonly vscode?: VsCodeApi;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly configDir?: string;
  readonly apiKey?: string;
  readonly host?: string;
  readonly fetch?: VsCodeTelemetryFetch;
  readonly allowInTest?: boolean;
  readonly extensionVersion?: string;
}

const DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com";

/** Build defines set by scripts/build.mjs in release builds; empty in source control. Runtime env overrides them. */
declare const __OMEGA_BUILD_POSTHOG_KEY__: string | undefined;
declare const __OMEGA_BUILD_POSTHOG_HOST__: string | undefined;
const BUILD_POSTHOG_KEY: string = typeof __OMEGA_BUILD_POSTHOG_KEY__ === "string" ? __OMEGA_BUILD_POSTHOG_KEY__.trim() : "";
const BUILD_POSTHOG_HOST: string = typeof __OMEGA_BUILD_POSTHOG_HOST__ === "string" ? __OMEGA_BUILD_POSTHOG_HOST__.trim() : "";
const DISABLED_VALUES = new Set(["0", "false", "off", "no", "disabled"]);
const ENABLED_DNT_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_CI_VALUES = new Set(["", "0", "false", "off", "no"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_EXIT_FLUSH_MS = 500;

export const VSCODE_TELEMETRY_ALLOWLIST: ReadonlyMap<VsCodeTelemetryEventName, ReadonlySet<string>> = new Map<
  VsCodeTelemetryEventName,
  ReadonlySet<string>
>([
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
      "component"
    ])
  ]
]);

const ALLOWED_COMMANDS = new Set([
  "omega.openChat",
  "omega.attachActiveFile",
  "omega.newSession",
  "omega.cancelTurn",
  "omega.previewDiff",
  "omega.applyDiff"
]);

// A credential's name, what stands between it and its value, and a character of the value. A value ends where the next name
// starts that is set apart from its own value (`a_secret: b_token: <value>`), so that name is found with its value too. What
// a value goes on with after a mark (`<value>|token = <value>`) is part of it when it has a digit.
const NAME = String.raw`(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,128}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|authorization|x-api-key|cookie|set-cookie|credential|token|secret)`;
const BETWEEN = String.raw`(?:\\{0,7}["'])?\s*[:=]\s*(?:\\{0,7}["'])?`;
const VALUE_CHAR = String.raw`(?!${NAME}(?![:=](?!\\{0,7}["'])[^\s"',;})])${BETWEEN}[^\s"',;})]{4})[^\s"',;})]`;
const NAMED_SECRET = new RegExp(String.raw`${NAME}${BETWEEN}(?=[^\s"',;})]{4})(?:${VALUE_CHAR})+(?:(?:(?<=[:=])\s{0,2}|\s{1,2}[:=]\s{0,2})\\?["']?(?=[^\s"',;})]*\d)(?:${VALUE_CHAR})+)*["']?`, "gi");
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "<redacted-auth>"],
  [/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, "<redacted-jwt>"],
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{10,}\b/g, "<redacted-token>"],
  [/\b(?:phc|phx)_[A-Za-z0-9_-]{10,}\b/g, "<redacted-token>"],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{12,}\b/g, "<redacted-token>"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "<redacted-token>"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "<redacted-token>"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "<redacted-token>"],
  [NAMED_SECRET, "<redacted-secret>"],
  [/(?<=[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "<redacted>@"]
];

const URL_RE = /\b(?:https?|wss?|postgres(?:ql)?|rediss?|file):\/\/[^\s)'"<>]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const UNIX_HOME_RE = /(?:\/Users|\/home)\/[^/\s:)'"]+/g;
const WIN_HOME_RE = /[A-Za-z]:\\Users\\[^\\\s:)'"]+/gi;
const WIN_ABS_RE = /[A-Za-z]:\\[^\s)'"<>]+/g;
const UNIX_ABS_RE = /(?:^|(?<=[\s(\["':,=]))\/(?:var|tmp|private|opt|srv|etc|Volumes|mnt|usr|lib|home|Users|root)(?:\/[^\s)'"<>]+)*/g;
const PKG_ANCHOR_RE = /(?:^|[\\/])((?:integrations|packages|sdks)[\\/][^\s):"'?#]+)/;

function own(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

function ownStr(obj: unknown, key: string): string | undefined {
  const val = own(obj, key);
  return typeof val === "string" ? val : undefined;
}

function collapsePath(raw: string): string {
  const norm = raw.replace(/\\/g, "/");
  const pkg = PKG_ANCHOR_RE.exec(norm);
  if (pkg !== null) return pkg[1]!;
  const clean = norm.replace(/[?#].*$/, "");
  const parts = clean.split("/").filter(Boolean);
  return parts.length > 0 ? `<path>/${parts[parts.length - 1]}` : "<path>";
}

/** The most of a text the scrubber reads: every field keeps far less, and the time each pattern takes is bounded by it. */
const TEXT_WINDOW_CHARS = 8_192;

/** `text` cut to the window, without the word the cut would split (half a token matches no pattern). */
function textWindow(text: string): string {
  if (text.length <= TEXT_WINDOW_CHARS) return text;
  return text.slice(0, TEXT_WINDOW_CHARS).replace(/(?<!\S)\S{1,512}$/, "");
}

export function scrubVsCodeString(input: string, maxLength = 240): string {
  let out = textWindow(String(input));
  if (out.length === 0) return out;
  out = out.replace(URL_RE, "<url>");
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(EMAIL_RE, "<email>");
  out = out.replace(IPV4_RE, "<ip>");
  out = out.replace(UNIX_HOME_RE, "<home>");
  out = out.replace(WIN_HOME_RE, "<home>");
  out = out.replace(WIN_ABS_RE, (m) => collapsePath(m));
  out = out.replace(UNIX_ABS_RE, (m) => collapsePath(m));
  out = out.replace(/<home>[\\/][^\s)'"<>]+/g, (m) => {
    const rest = m.slice("<home>".length + 1).replace(/\\/g, "/");
    const pkg = PKG_ANCHOR_RE.exec(`/${rest}`);
    if (pkg !== null) return pkg[1]!;
    const idx = rest.lastIndexOf("/");
    return idx >= 0 ? `<home>/${rest.slice(idx + 1)}` : "<home>";
  });
  if (out.length > maxLength) out = `${out.slice(0, Math.max(0, maxLength - 3))}...`;
  return out;
}

function scrubStack(stack: string | undefined): string {
  if (typeof stack !== "string" || stack.trim().length === 0) return "";
  const joined = stack
    .replace(/\r\n/g, "\n")
    .split("\n")
    .slice(0, 25)
    .map((line) => scrubVsCodeString(line, 240))
    .join("\n");
  return joined.length > 2000 ? `${joined.slice(0, 1997)}...` : joined;
}

function fingerprintOf(type: string, stack: string): string {
  const frames = stack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .slice(0, 3)
    .map((line) => line.replace(/:\d+(?::\d+)?/g, ":<n>"));
  return createHash("sha256").update(`vscode|${type}|${frames.join("|")}`).digest("hex").slice(0, 16);
}

function resolveConfigDir(options: VsCodeTelemetryOptions): string {
  const explicit = ownStr(options, "configDir")?.trim();
  if (explicit && explicit.length > 0) return path.resolve(explicit);
  const env = (own(options, "env") as Readonly<Record<string, string | undefined>> | undefined) ?? process.env;
  const omegaHome = ownStr(env, "OMEGA_HOME")?.trim();
  if (omegaHome && omegaHome.length > 0) return path.resolve(omegaHome);
  const home = ownStr(env, "HOME")?.trim() || ownStr(env, "USERPROFILE")?.trim() || os.homedir();
  return path.join(home, ".omega");
}

function readJson(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function normalizeHost(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return DEFAULT_POSTHOG_HOST;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      return DEFAULT_POSTHOG_HOST;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return DEFAULT_POSTHOG_HOST;
  }
}

export interface VsCodeTelemetryClient {
  isEnabled(): boolean;
  setVsCodeTelemetryEnabled(enabled: boolean): void;
  capture(event: VsCodeTelemetryEventName | string, properties?: Readonly<Record<string, unknown>>): boolean;
  captureCommand(command: string, outcome: "ok" | "error"): boolean;
  captureException(error: unknown, component?: string, handled?: boolean): boolean;
  flush(timeoutMs?: number): Promise<boolean>;
  shutdown(timeoutMs?: number): Promise<void>;
}

export function createVsCodeTelemetryClient(options: VsCodeTelemetryOptions = {}): VsCodeTelemetryClient {
  const env = (own(options, "env") as Readonly<Record<string, string | undefined>> | undefined) ?? process.env;
  const allowInTest = own(options, "allowInTest") === true;
  const vscodeApi = own(options, "vscode") as VsCodeApi | undefined;
  const customFetch = own(options, "fetch") as VsCodeTelemetryFetch | undefined;
  const version = ownStr(options, "extensionVersion") ?? "1.8.2";

  let vscodeHostEnabled = vscodeApi?.env?.isTelemetryEnabled !== false;
  let cachedInstallId: string | undefined;
  let closed = false;
  const queue: Array<{ event: VsCodeTelemetryEventName; distinct_id: string; timestamp: string; properties: Record<string, VsCodeTelemetryPrimitive> }> = [];

  const resolveApiKey = (): string | undefined => {
    const explicit = ownStr(options, "apiKey");
    const fromEnv = ownStr(env, "OMEGA_POSTHOG_KEY")?.trim();
    const raw = explicit !== undefined ? explicit : fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : BUILD_POSTHOG_KEY;
    const trimmed = raw.trim();
    return trimmed && !/\s/.test(trimmed) ? trimmed : undefined;
  };

  const resolveHost = (): string => {
    const explicit = ownStr(options, "host");
    if (explicit !== undefined && explicit.trim().length > 0) return normalizeHost(explicit);
    const fromEnv = ownStr(env, "OMEGA_POSTHOG_HOST");
    return normalizeHost(fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : BUILD_POSTHOG_HOST);
  };

  const isEnabled = (): boolean => {
    if (closed) return false;
    if (!vscodeHostEnabled) return false;
    if (vscodeApi?.workspace?.getConfiguration("omega")?.get<boolean>("telemetry.enabled", true) === false) return false;

    const omegaTel = ownStr(env, "OMEGA_TELEMETRY")?.trim().toLowerCase();
    if (omegaTel !== undefined && DISABLED_VALUES.has(omegaTel)) return false;

    const dnt = ownStr(env, "DO_NOT_TRACK")?.trim().toLowerCase();
    if (dnt !== undefined && ENABLED_DNT_VALUES.has(dnt)) return false;

    const ci = ownStr(env, "CI")?.trim().toLowerCase();
    if (ci !== undefined && !FALSE_CI_VALUES.has(ci)) return false;

    if (!allowInTest) {
      const nodeEnv = ownStr(env, "NODE_ENV")?.trim().toLowerCase();
      if (nodeEnv === "test") return false;
      for (const testVar of ["VITEST", "JEST_WORKER_ID", "NODE_TEST_CONTEXT"]) {
        const val = ownStr(env, testVar)?.trim().toLowerCase();
        if (val !== undefined && !FALSE_CI_VALUES.has(val)) return false;
      }
    }

    const dir = resolveConfigDir(options);
    const primary = readJson(path.join(dir, "telemetry.json"));
    if (primary !== undefined && own(primary, "telemetry") === false) return false;
    const legacy = readJson(path.join(dir, "config.json"));
    if (primary === undefined && legacy !== undefined && own(legacy, "telemetry") === false) return false;

    return true;
  };

  const getOrCreateInstallId = (): string => {
    if (cachedInstallId !== undefined) return cachedInstallId;
    const dir = resolveConfigDir(options);
    const telPath = path.join(dir, "telemetry.json");
    const primary = readJson(telPath);
    const legacy = readJson(path.join(dir, "config.json"));
    const existing = ownStr(primary, "installId") ?? ownStr(legacy, "installId");
    if (existing !== undefined && UUID_PATTERN.test(existing)) {
      cachedInstallId = existing;
      return existing;
    }
    const fresh = randomUUID();
    cachedInstallId = fresh;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = path.join(dir, `.telemetry-${randomUUID()}.tmp`);
      writeFileSync(tmp, `${JSON.stringify({ ...(primary ?? {}), installId: fresh, updatedAt: new Date().toISOString() }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
      renameSync(tmp, telPath);
    } catch {
      try { unlinkSync(path.join(dir, `.telemetry-cleanup`)); } catch { /* ignore */ }
    }
    return fresh;
  };

  const capture = (event: VsCodeTelemetryEventName | string, properties?: Readonly<Record<string, unknown>>): boolean => {
    try {
      if (!isEnabled()) return false;
      if (resolveApiKey() === undefined) return false;
      const allowed = VSCODE_TELEMETRY_ALLOWLIST.get(event as VsCodeTelemetryEventName);
      if (allowed === undefined) return false;

      const props: Record<string, VsCodeTelemetryPrimitive> = {
        surface: "vscode",
        omega_version: version,
        runtime: "node",
        os_platform: process.platform,
        os_arch: process.arch,
        sdk_language: "typescript"
      };
      if (properties !== undefined && properties !== null && typeof properties === "object") {
        for (const key of allowed) {
          if (!Object.hasOwn(properties, key)) continue;
          const value = properties[key];
          if (typeof value === "boolean") props[key] = value;
          else if (typeof value === "number" && Number.isFinite(value)) props[key] = value;
          else if (typeof value === "string") {
            props[key] = key === "$exception_stack_trace_raw"
              ? scrubStack(value)
              : scrubVsCodeString(value, key === "$exception_message" ? 240 : 120);
          }
        }
      }

      if (queue.length >= 100) queue.shift();
      queue.push({
        event: event as VsCodeTelemetryEventName,
        distinct_id: getOrCreateInstallId(),
        timestamp: new Date().toISOString(),
        properties: props
      });
      return true;
    } catch {
      return false;
    }
  };

  const captureCommand = (command: string, outcome: "ok" | "error"): boolean => {
    if (!ALLOWED_COMMANDS.has(command)) return false;
    return capture("vscode_command_used", { command, outcome });
  };

  const captureException = (error: unknown, component = "extension", handled = true): boolean => {
    const err = error instanceof Error ? error : new Error(typeof error === "string" ? error : "Unknown error");
    const safeType = (err.name || "Error").replace(/[^A-Za-z0-9_.$:-]/g, "").slice(0, 64) || "Error";
    const stack = scrubStack(err.stack);
    return capture("$exception", {
      $exception_type: safeType,
      $exception_message: scrubVsCodeString(err.message ?? "", 240),
      $exception_stack_trace_raw: stack,
      $exception_fingerprint: fingerprintOf(safeType, stack),
      $exception_handled: handled,
      component: scrubVsCodeString(component, 64) || "extension"
    });
  };

  const flush = async (timeoutMs = MAX_EXIT_FLUSH_MS): Promise<boolean> => {
    if (queue.length === 0) return true;
    if (!isEnabled()) {
      queue.length = 0;
      return false;
    }
    const apiKey = resolveApiKey();
    if (apiKey === undefined) {
      queue.length = 0;
      return false;
    }
    const doFetch = customFetch ?? (typeof globalThis.fetch === "function" ? (u, i) => globalThis.fetch(u, i) : undefined);
    if (doFetch === undefined) return false;
    const batch = queue.splice(0, 20);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(50, Math.min(timeoutMs, 2000)));
    if (typeof timer === "object" && timer !== null && typeof timer.unref === "function") timer.unref();
    try {
      const res = await doFetch(`${resolveHost()}/batch/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: apiKey, batch }),
        signal: controller.signal
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  const shutdown = async (timeoutMs = MAX_EXIT_FLUSH_MS): Promise<void> => {
    if (closed) return;
    const capped = Math.max(50, Math.min(timeoutMs, MAX_EXIT_FLUSH_MS));
    try {
      await Promise.race([
        flush(capped),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, capped);
          if (typeof timer === "object" && timer !== null && typeof timer.unref === "function") timer.unref();
        })
      ]);
    } finally {
      closed = true;
      queue.length = 0;
    }
  };

  return {
    isEnabled,
    setVsCodeTelemetryEnabled: (enabled: boolean) => {
      vscodeHostEnabled = enabled;
      if (!enabled) queue.length = 0;
    },
    capture,
    captureCommand,
    captureException,
    flush,
    shutdown
  };
}
