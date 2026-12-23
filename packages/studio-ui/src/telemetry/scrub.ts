// Lightweight browser-safe scrubber and strict per-event allow-list for Omega Studio UI telemetry.

export type StudioUiEventName =
  | "studio_opened"
  | "studio_view_changed"
  | "studio_run_inspected"
  | "studio_trace_forked"
  | "studio_feature_used"
  | "$exception";

export type StudioUiTelemetryPrimitive = string | number | boolean;

export const STUDIO_UI_EVENT_ALLOWLIST: ReadonlyMap<StudioUiEventName, ReadonlySet<string>> = new Map<
  StudioUiEventName,
  ReadonlySet<string>
>([
  ["studio_opened", new Set(["server_mode", "embedded", "theme", "entry_count_bucket"])],
  ["studio_view_changed", new Set(["from_view", "to_view"])],
  ["studio_run_inspected", new Set(["inspect_kind", "run_status"])],
  ["studio_trace_forked", new Set(["fork_kind", "has_patch", "has_breakpoints", "outcome"])],
  ["studio_feature_used", new Set(["feature", "action"])],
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

// A credential's name, what stands between it and its value, and a character of the value. A value ends where the next name
// starts that is set apart from its own value (`a_secret: b_token: <value>`), so that name is found with its value too. What
// a value goes on with after a mark (`<value>|token = <value>`) is part of it when it has a digit.
const NAME = String.raw`(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,128}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|authorization|x-api-key|cookie|set-cookie|credential|token|secret)`;
const BETWEEN = String.raw`(?:\\{0,7}["'])?\s*[:=]\s*(?:\\{0,7}["'])?`;
const NEXT_NAME = String.raw`${NAME}(?![:=](?!\\{0,7}["'])[^\s"',;})])${BETWEEN}[^\s"',;})]{4}`;
const VALUE_CHAR = String.raw`(?!${NEXT_NAME})[^\s"',;})]`;
const NAMED_SECRET = new RegExp(String.raw`${NAME}${BETWEEN}(?=[^\s"',;})]{4})(?:${VALUE_CHAR})+(?:(?:(?<=[:=])\s{0,2}|\s{1,2}[:=]\s{0,2})\\?["']?(?=[^\s"',;})]*\d)(?:${VALUE_CHAR})+)*["']?`, "gi");
const QUERY_SECRET = new RegExp(String.raw`([?&](?:key|token|api_key|apikey|secret|password|auth|access_token|sig|signature)=)(?:(?!${NEXT_NAME})[^&#\s])+`, "gi");
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "<redacted-auth>"],
  [/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, "<redacted-jwt>"],
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{10,}\b/g, "<redacted-token>"],
  [/\b(?:phc|phx)_[A-Za-z0-9_-]{10,}\b/g, "<redacted-token>"],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{12,}\b/g, "<redacted-token>"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "<redacted-token>"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "<redacted-token>"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "<redacted-token>"],
  [/\b(?:npm|pypi|studio|omega)[-_][A-Za-z0-9_-]{12,}\b/gi, "<redacted-token>"],
  [QUERY_SECRET, "$1<redacted>"],
  [
    NAMED_SECRET,
    "<redacted-secret>"
  ]
];

const URL_RE = /\b(?:https?|wss?|postgres(?:ql)?|rediss?|mongodb(?:\+srv)?|amqps?|ftps?|file):\/\/[^\s)'"<>]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const UNIX_HOME_RE = /(?:\/Users|\/home)\/[^/\s:)'"]+/g;
const WIN_HOME_RE = /[A-Za-z]:\\Users\\[^\\\s:)'"]+/gi;
const WIN_ABS_PATH_RE = /[A-Za-z]:\\[^\s)'"<>]+/g;
const UNIX_ABS_PATH_RE = /(?:^|(?<=[\s(\["':,=]))\/(?:var|tmp|private|opt|srv|etc|Volumes|mnt|usr|lib|home|Users|root)(?:\/[^\s)'"<>]+)*/g;
const PACKAGE_ANCHOR_RE = /(?:^|[\\/])((?:packages|sdks|integrations|assets)[\\/][^\s):"'?#]+)/;

function collapsePath(raw: string): string {
  const normalized = raw.replace(/\\/g, "/");
  const pkg = PACKAGE_ANCHOR_RE.exec(normalized);
  if (pkg !== null) return pkg[1]!;
  const clean = normalized.replace(/[?#].*$/, "");
  const parts = clean.split("/").filter((part) => part.length > 0);
  const leaf = parts.length > 0 ? parts[parts.length - 1]! : "";
  return leaf.length > 0 ? `<path>/${leaf}` : "<path>";
}

/** The most of a text the scrubber reads: every field keeps far less, and the time each pattern takes is bounded by it. */
const TEXT_WINDOW_CHARS = 8_192;

/** `text` cut to the window, without the word the cut would split (half a token matches no pattern). */
function textWindow(text: string): string {
  if (text.length <= TEXT_WINDOW_CHARS) return text;
  return text.slice(0, TEXT_WINDOW_CHARS).replace(/(?<!\S)\S{1,512}$/, "");
}

export function scrubBrowserString(input: string, maxLength = 120): string {
  let out = textWindow(String(input));
  if (out.length === 0) return out;
  // Preserve only asset/package basename for URLs inside stack frames, scrub all other URLs to <url>.
  out = out.replace(URL_RE, (match) => {
    const pkg = PACKAGE_ANCHOR_RE.exec(match);
    return pkg !== null ? pkg[1]! : "<url>";
  });
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(EMAIL_RE, "<email>");
  out = out.replace(IPV4_RE, "<ip>");
  out = out.replace(UNIX_HOME_RE, "<home>");
  out = out.replace(WIN_HOME_RE, "<home>");
  out = out.replace(WIN_ABS_PATH_RE, (match) => collapsePath(match));
  out = out.replace(UNIX_ABS_PATH_RE, (match) => collapsePath(match));
  out = out.replace(/<home>[\\/][^\s)'"<>]+/g, (match) => {
    const rest = match.slice("<home>".length + 1).replace(/\\/g, "/");
    const pkg = PACKAGE_ANCHOR_RE.exec(`/${rest}`);
    if (pkg !== null) return pkg[1]!;
    const idx = rest.lastIndexOf("/");
    const leaf = idx >= 0 ? rest.slice(idx + 1) : rest;
    return leaf.length > 0 ? `<home>/${leaf}` : "<home>";
  });
  if (out.length > maxLength) {
    out = `${out.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return out;
}

export function scrubBrowserStack(stack: string | undefined): string {
  if (typeof stack !== "string" || stack.trim().length === 0) return "";
  const lines = stack
    .replace(/\r\n/g, "\n")
    .split("\n")
    .slice(0, 25)
    .map((line) => scrubBrowserString(line, 240));
  const joined = lines.join("\n");
  return joined.length > 2000 ? `${joined.slice(0, 1997)}...` : joined;
}

function fnv1aHex(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function computeBrowserExceptionFingerprint(exceptionType: string, scrubbedStack: string): string {
  const frames = scrubbedStack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at ") || line.includes("@"))
    .slice(0, 3)
    .map((line) => line.replace(/:\d+(?::\d+)?/g, ":<n>"));
  const basis = `studio-ui|${exceptionType}|${frames.join("|")}`;
  return `${fnv1aHex(basis, 0x811c9dc5)}${fnv1aHex(`${basis}#2`, 0x01000193)}`;
}

export function buildBrowserExceptionProperties(
  error: unknown,
  component: string,
  handled: boolean
): Record<string, StudioUiTelemetryPrimitive> {
  let name = "Error";
  let message = "";
  let stack = "";
  if (error instanceof Error) {
    name = typeof error.name === "string" && error.name.trim().length > 0 ? error.name.trim() : "Error";
    message = typeof error.message === "string" ? error.message : "";
    stack = typeof error.stack === "string" ? error.stack : "";
  } else if (error !== null && typeof error === "object") {
    const n = Object.hasOwn(error, "name") ? (error as Record<string, unknown>).name : undefined;
    const m = Object.hasOwn(error, "message") ? (error as Record<string, unknown>).message : undefined;
    const s = Object.hasOwn(error, "stack") ? (error as Record<string, unknown>).stack : undefined;
    if (typeof n === "string" && n.trim().length > 0) name = n.trim();
    if (typeof m === "string") message = m;
    if (typeof s === "string") stack = s;
  } else if (typeof error === "string") {
    message = error;
  }
  const safeType = name.replace(/[^A-Za-z0-9_.$:-]/g, "").slice(0, 64) || "Error";
  const scrubbedStack = scrubBrowserStack(stack);
  return {
    $exception_type: safeType,
    $exception_message: scrubBrowserString(message, 240),
    $exception_stack_trace_raw: scrubbedStack,
    $exception_fingerprint: computeBrowserExceptionFingerprint(safeType, scrubbedStack),
    $exception_handled: handled,
    component: scrubBrowserString(component, 64) || "unknown"
  };
}

export function sanitizeStudioUiEvent(
  event: string,
  rawProps?: Readonly<Record<string, unknown>>
): { readonly event: StudioUiEventName; readonly properties: Record<string, StudioUiTelemetryPrimitive> } | undefined {
  const allowed = STUDIO_UI_EVENT_ALLOWLIST.get(event as StudioUiEventName);
  if (allowed === undefined) return undefined;
  const clean: Record<string, StudioUiTelemetryPrimitive> = {};
  if (rawProps !== undefined && rawProps !== null && typeof rawProps === "object") {
    for (const key of allowed) {
      if (!Object.hasOwn(rawProps, key)) continue;
      const value = rawProps[key];
      if (typeof value === "boolean") clean[key] = value;
      else if (typeof value === "number" && Number.isFinite(value)) clean[key] = value;
      else if (typeof value === "string") {
        clean[key] = key === "$exception_stack_trace_raw"
          ? scrubBrowserStack(value)
          : scrubBrowserString(value, key === "$exception_message" ? 240 : 120);
      }
    }
  }
  return { event: event as StudioUiEventName, properties: clean };
}

export function bucketEntryCount(count: number): "0" | "1" | "2-5" | "6-20" | "21+" {
  if (count <= 0) return "0";
  if (count === 1) return "1";
  if (count <= 5) return "2-5";
  if (count <= 20) return "6-20";
  return "21+";
}
