import { createHash } from "node:crypto";
import os from "node:os";
import { regExpExec, regExpMatchAll, regExpReplace, regExpTest } from "../own-fields.js";
import { collectKnownSecretValues } from "../provider-secret-mask.js";
import { redactSecretsInTextAndJson } from "../json-text-redaction.js";
import type { SecretFinder } from "../secret-redaction.js";

/** Path prefixes stripped when redacting strings and crash stack traces. */
export interface OssTelemetryScrubOptions {
  readonly workspaceRoot?: string;
  readonly homeDir?: string;
  readonly maxLength?: number;
}

const MAX_MESSAGE_LENGTH = 240;
const MAX_STACK_LENGTH = 2000;
const MAX_STACK_LINES = 25;

// A credential's name, what stands between it and its value, and a character of the value. A value ends where the next name
// starts that is set apart from its own value (`a_secret: b_token: <value>`), so that name is found with its value too. What
// a value goes on with after a mark (`<value>|token = <value>`) is part of it when it has a digit.
const NAME = String.raw`(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,128}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|authorization|x-api-key|cookie|set-cookie|token|secret)`;
const BETWEEN = String.raw`(?:\\{0,7}["'])?\s*[:=]\s*(?:\\{0,7}["'])?`;
const VALUE_CHAR = String.raw`(?!${NAME}(?![:=](?!\\{0,7}["'])[^\s"',;})])${BETWEEN}[^\s"',;})]{4})[^\s"',;})]`;
const NAMED_SECRET = new RegExp(String.raw`(${NAME}${BETWEEN})(?=[^\s"',;})]{4})(?:${VALUE_CHAR})+(?:(?:(?<=[:=])\s{0,2}|\s{1,2}[:=]\s{0,2})\\?["']?(?=[^\s"',;})]*\d)(?:${VALUE_CHAR})+)*["']?`, "gi");
// Secret detection patterns, built without literal secret fixtures. The first group of a pattern, where it has one, is what stays readable before the secret.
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
  [NAMED_SECRET, "<redacted-secret>"],
  [/([?&](?:key|token|api_key|apikey|secret|password|auth|access_token|sig|signature)=)[^&#\s]+/gi, "$1<redacted>"]
];

const BACKSLASH_RE = /\\/g;
const WHITESPACE_RE = /\s/;
const QUERY_HASH_RE = /[?#].*$/;
const REGEXP_SPECIAL_RE = /[.*+?^${}()|[\]\\]/g;
const FILE_SCHEME_RE = /^file:\/\//i;
const PLACEHOLDER_PATH_RE = /<(?:home|workspace)>[\\/][^\s)'"<>]+/g;
const CRLF_RE = /\r\n/g;
const LINE_NUM_RE = /:\d+(?::\d+)?/g;
const SAFE_TYPE_RE = /[^A-Za-z0-9_.$:-]/g;

const PACKAGE_ANCHOR_RE = /(?:^|[\\/])((?:packages|sdks|integrations|node_modules)[\\/][^\s):"'']+)/;
const FILE_URL_RE = /file:\/\/\/?[^\s)'"]+/gi;
const URL_RE = /\b(?:https?|wss?|postgres(?:ql)?|rediss?|mongodb(?:\+srv)?|amqps?|ftps?|mysql):\/\/[^\s)'"<>]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const UNIX_HOME_RE = /(?:\/Users|\/home)\/[^/\s:)'"]+/g;
const UNIX_ROOT_HOME_RE = /\/root(?=\/|$)/g;
const WIN_HOME_RE = /[A-Za-z]:\\Users\\[^\\\s:)'"]+/gi;
const WIN_ABS_PATH_RE = /[A-Za-z]:\\[^\s)'"<>]+/g;
const UNIX_ABS_PATH_RE = /(?:^|(?<=[\s(\["':,=]))\/(?:var|tmp|private|opt|srv|etc|Volumes|mnt|media|proc|run|usr|lib|home|Users|root)(?:\/[^\s)'"<>]+)*/g;

function escapeRegExp(value: string): string {
  return regExpReplace(value, REGEXP_SPECIAL_RE, "\\$&");
}

function normalizeAbsolutePath(rawPath: string): string {
  const normalized = regExpReplace(rawPath, BACKSLASH_RE, "/");
  const pkgMatch = regExpExec(PACKAGE_ANCHOR_RE, normalized);
  if (pkgMatch !== null) {
    return regExpReplace(pkgMatch[1]!, BACKSLASH_RE, "/");
  }
  const clean = regExpReplace(normalized, QUERY_HASH_RE, "");
  const parts = clean.split("/").filter((segment) => segment.length > 0);
  const tail = parts.length > 0 ? parts[parts.length - 1]! : "";
  return tail.length > 0 ? `<path>/${tail}` : "<path>";
}

/**
 * Scrub secrets, credentials, URLs, emails, IPs, home directories, workspace paths,
 * and absolute filesystem paths from an arbitrary string.
 */
export function scrubTelemetryString(input: string, options: OssTelemetryScrubOptions = {}): string {
  let out = redactTelemetrySecrets(String(input), telemetrySecrets);
  if (out.length === 0) return out;

  const homeDir = (Object.hasOwn(options, "homeDir") ? options.homeDir : undefined) ?? (() => {
    try { return os.homedir(); } catch { return undefined; }
  })();
  const workspaceRoot = (Object.hasOwn(options, "workspaceRoot") ? options.workspaceRoot : undefined) ?? (() => {
    try { return process.cwd(); } catch { return undefined; }
  })();

  if (workspaceRoot !== undefined && workspaceRoot.length > 1) {
    const wsVariants = new Set([workspaceRoot, regExpReplace(workspaceRoot, BACKSLASH_RE, "/")]);
    for (const variant of wsVariants) {
      out = regExpReplace(out, new RegExp(escapeRegExp(variant), "g"), "<workspace>");
    }
  }
  if (homeDir !== undefined && homeDir.length > 1) {
    const homeVariants = new Set([homeDir, regExpReplace(homeDir, BACKSLASH_RE, "/")]);
    for (const variant of homeVariants) {
      out = regExpReplace(out, new RegExp(escapeRegExp(variant), "g"), "<home>");
    }
  }

  out = regExpReplace(out, FILE_URL_RE, (match) => {
    const withoutScheme = regExpReplace(match, FILE_SCHEME_RE, "");
    return normalizeAbsolutePath(withoutScheme);
  });

  out = regExpReplace(out, URL_RE, "<url>");

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = regExpReplace(out, pattern, replacement);
  }

  out = regExpReplace(out, EMAIL_RE, "<email>");
  out = regExpReplace(out, IPV4_RE, "<ip>");
  out = regExpReplace(out, UNIX_HOME_RE, "<home>");
  out = regExpReplace(out, UNIX_ROOT_HOME_RE, "<home>");
  out = regExpReplace(out, WIN_HOME_RE, "<home>");
  out = regExpReplace(out, WIN_ABS_PATH_RE, (match) => normalizeAbsolutePath(match));
  out = regExpReplace(out, UNIX_ABS_PATH_RE, (match) => normalizeAbsolutePath(match));

  out = regExpReplace(out, PLACEHOLDER_PATH_RE, (match) => {
    const prefix = match.startsWith("<home>") ? "<home>" : "<workspace>";
    const rest = regExpReplace(match.slice(prefix.length + 1), BACKSLASH_RE, "/");
    const pkgMatch = regExpExec(PACKAGE_ANCHOR_RE, `/${rest}`);
    if (pkgMatch !== null) return pkgMatch[1]!;
    const lastSlash = rest.lastIndexOf("/");
    const leaf = lastSlash >= 0 ? rest.slice(lastSlash + 1) : rest;
    return leaf.length > 0 ? `${prefix}/${leaf}` : prefix;
  });

  const maxLength = Object.hasOwn(options, "maxLength") && typeof options.maxLength === "number"
    ? options.maxLength
    : MAX_MESSAGE_LENGTH;
  if (out.length > maxLength) {
    out = `${out.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return out;
}

/** The most of a text telemetry reads: every telemetry field keeps far less, and the scrubbing after this reads only this. */
const TELEMETRY_TEXT_WINDOW_CHARS = 8_192;

/**
 * The shared secret redaction every other egress uses (name rules in any spelling, JSON held in the text by key, private
 * keys, token shapes, URL credentials) plus the process's own credential values, before the telemetry-specific
 * scrubbing. Every Node telemetry scrubber calls it first, so their secret rules cannot drift apart. It reads only the
 * first {@link TELEMETRY_TEXT_WINDOW_CHARS} characters (a word cut there is dropped), so the time every later step takes
 * is bounded whatever the size of the error. `find` finds what the scrubber's own secret rules mask, in the same text.
 */
export function redactTelemetrySecrets(text: string, find?: SecretFinder): string {
  if (text.length === 0) return text;
  let values: readonly string[] = [];
  try { values = collectKnownSecretValues(process.env).values; } catch { /* the rules still apply */ }
  return redactSecretsInTextAndJson(telemetryWindow(text), { values, ...(find === undefined ? {} : { find }) });
}
/** What {@link SECRET_PATTERNS} find in `text`. */
const telemetrySecrets: SecretFinder = (text) => SECRET_PATTERNS.flatMap(([pattern]) =>
  regExpMatchAll(text, pattern).map(({ 0: match, 1: kept, index }) => [index + (kept?.length ?? 0), index + match.length] as const));

/** `text` cut to the telemetry window, without the word the cut would split (a token half kept matches no shape). */
function telemetryWindow(text: string): string {
  if (text.length <= TELEMETRY_TEXT_WINDOW_CHARS) return text;
  let end = TELEMETRY_TEXT_WINDOW_CHARS;
  while (end > TELEMETRY_TEXT_WINDOW_CHARS - 512 && !regExpTest(WHITESPACE_RE, text[end - 1]!)) end -= 1;
  return text.slice(0, end > TELEMETRY_TEXT_WINDOW_CHARS - 512 ? end : TELEMETRY_TEXT_WINDOW_CHARS);
}

/** Scrub a stack trace line-by-line, bounded to safe line count and total length. */
export function scrubStackTrace(stack: string | undefined, options: OssTelemetryScrubOptions = {}): string {
  if (typeof stack !== "string" || stack.trim().length === 0) return "";
  // Credentials first, on the whole stack, so a block that spans lines (a private key in the message) is seen whole.
  const lines = regExpReplace(redactTelemetrySecrets(stack, telemetrySecrets), CRLF_RE, "\n")
    .split("\n")
    .slice(0, MAX_STACK_LINES)
    .map((line) => scrubTelemetryString(line, { ...options, maxLength: 240 }));
  let joined = lines.join("\n");
  if (joined.length > MAX_STACK_LENGTH) {
    joined = `${joined.slice(0, MAX_STACK_LENGTH - 3)}...`;
  }
  return joined;
}

/** Compute a deterministic fingerprint for PostHog exception grouping. */
export function computeExceptionFingerprint(surface: string, exceptionType: string, scrubbedStack: string): string {
  const frames = scrubbedStack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at ") || line.startsWith("File "))
    .slice(0, 3)
    .map((line) => regExpReplace(line, LINE_NUM_RE, ":<n>"));
  const basis = `${surface}|${exceptionType}|${frames.join("|")}`;
  return createHash("sha256").update(basis).digest("hex").slice(0, 16);
}

/** Raw error and context input accepted by `buildScrubbedExceptionProperties`. */
export interface ScrubbedExceptionInput {
  readonly surface: string;
  readonly component?: string;
  readonly handled?: boolean;
  readonly operation?: string;
  readonly errorCode?: string;
  readonly scrubOptions?: OssTelemetryScrubOptions;
}

/** PostHog `$exception` properties produced after scrubbing and fingerprinting. */
export interface ScrubbedExceptionProperties {
  readonly $exception_type: string;
  readonly $exception_message: string;
  readonly $exception_stack_trace_raw: string;
  readonly $exception_fingerprint: string;
  readonly $exception_handled: boolean;
  readonly component: string;
  readonly operation?: string;
  readonly error_code?: string;
}

/** Convert an unknown error into strictly scrubbed PostHog `$exception` properties. */
export function buildScrubbedExceptionProperties(
  error: unknown,
  context: ScrubbedExceptionInput
): ScrubbedExceptionProperties {
  const scrubOptions = Object.hasOwn(context, "scrubOptions") ? context.scrubOptions : undefined;
  let exceptionType = "Error";
  let rawMessage = "";
  let rawStack = "";

  if (error instanceof Error) {
    exceptionType = typeof error.name === "string" && error.name.trim().length > 0 ? error.name.trim() : "Error";
    rawMessage = typeof error.message === "string" ? error.message : "";
    rawStack = typeof error.stack === "string" ? error.stack : "";
  } else if (error !== null && typeof error === "object") {
    const nameVal = Object.hasOwn(error, "name") ? (error as Record<string, unknown>).name : undefined;
    const msgVal = Object.hasOwn(error, "message") ? (error as Record<string, unknown>).message : undefined;
    const stackVal = Object.hasOwn(error, "stack") ? (error as Record<string, unknown>).stack : undefined;
    if (typeof nameVal === "string" && nameVal.trim().length > 0) exceptionType = nameVal.trim();
    if (typeof msgVal === "string") rawMessage = msgVal;
    if (typeof stackVal === "string") rawStack = stackVal;
  } else if (typeof error === "string") {
    rawMessage = error;
  }

  const safeType = regExpReplace(exceptionType, SAFE_TYPE_RE, "").slice(0, 64) || "Error";
  const scrubbedMessage = scrubTelemetryString(rawMessage, { ...scrubOptions, maxLength: MAX_MESSAGE_LENGTH });
  const scrubbedStack = scrubStackTrace(rawStack, scrubOptions);
  const fingerprint = computeExceptionFingerprint(context.surface, safeType, scrubbedStack);
  const component = scrubTelemetryString(context.component ?? "unknown", { ...scrubOptions, maxLength: 64 }) || "unknown";

  return {
    $exception_type: safeType,
    $exception_message: scrubbedMessage,
    $exception_stack_trace_raw: scrubbedStack,
    $exception_fingerprint: fingerprint,
    $exception_handled: context.handled === true,
    component,
    ...(context.operation !== undefined ? { operation: scrubTelemetryString(context.operation, { ...scrubOptions, maxLength: 64 }) } : {}),
    ...(context.errorCode !== undefined ? { error_code: scrubTelemetryString(context.errorCode, { ...scrubOptions, maxLength: 64 }) } : {})
  };
}
