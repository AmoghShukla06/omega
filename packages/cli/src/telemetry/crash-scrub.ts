/**
 * @module telemetry/crash-scrub
 *
 * Scrubs crash messages and stack traces of user home directories, workspace paths,
 * arbitrary local paths, URLs, email addresses, and API keys/tokens before computing
 * a deterministic crash fingerprint.
 */
import os from "node:os";
import path from "node:path";
import { redactTelemetrySecrets } from "@omega/core/oss-telemetry";
import {
  regExpExec,
  regExpMatchAll,
  regExpReplace,
  regExpTest,
  splitLiteral,
} from "../own-fields.js";
import { withoutRefusalReasons } from "./agent-spec-refusal.js";

export interface CrashScrubOptions {
  readonly homeDir?: string;
  readonly workspaceRoot?: string;
}

export interface ScrubbedCrashReport {
  readonly errorName: string;
  readonly errorMessage: string;
  readonly stackTrace: string;
  readonly crashFingerprint: string;
}

const MAX_STACK_LINES = 20;
const MAX_STACK_CHARS = 4_096;
const MAX_MESSAGE_CHARS = 320;
// The raw message and stack are cut to this before scrubbing, which bounds the text every pattern below reads.
const MAX_RAW_CHARS = 65_536;

const UNIX_HOME_RE = /\/(?:Users|home)\/[^\s/:'")]+/gu;
const WIN_HOME_RE = /[A-Za-z]:\\Users\\[^\s\\:'")]+/gu;
const FILE_URL_RE = /file:\/\/[^\s)'"]+/gu;
// A dot starts a path only after a name ("$.tools./srv/x"), so a relative path ("./a/b", "../a/b") stays as it is.
const ABS_PATH_RE =
  /(?:^|[\s(:'"=,;[{`|]|(?<=[\p{L}\p{N}_$\])}>-])\.)((?:\/[A-Za-z0-9._-]+){2,}(?::\d+(?::\d+)?)?)/gu;
const LOC_SUFFIX_RE = /:(\d+(?::\d+)?)$/u;
// One path segment: anything but a separator, whitespace, a quote, a bracket or a list delimiter, so folder names with
// non-ASCII letters (café, 文档) are whole segments. A segment that a separator follows may hold single spaces
// ("Program Files", "My Drive"); the last one may not, so a path ends at the first space after it.
const PATH_SEG = String.raw`[^\\/\s'"()<>\[\]{}|,;]+`;
// A segment that a separator follows may also hold bracketed groups, with single spaces inside them, and a trailing
// comma or semicolon per word ("New folder (2)", "Dropbox (Team Name)", "Smith, J"). A bracket has to close, so the "(" that
// opens a later "(C:\…" never joins two paths; each alternative starts on a different character, so matching
// stays linear.
const PATH_BRACKET = String.raw`(?:\(${PATH_SEG}(?: ${PATH_SEG})*\)|\[${PATH_SEG}(?: ${PATH_SEG})*\])`;
const PATH_MID_SEG = String.raw`(?:${PATH_SEG}(?:${PATH_BRACKET}(?:${PATH_SEG})?)*|${PATH_BRACKET}(?:(?:${PATH_SEG})?${PATH_BRACKET})*(?:${PATH_SEG})?)[,;]?`;
// A separator, or the doubled backslash of a JSON-escaped Windows path ("C:\\Users\\x").
const PATH_SEP = String.raw`(?:\\\\|[\\/])`;
const PATH_BODY = String.raw`(?:${PATH_SEP}${PATH_MID_SEG}(?: ${PATH_MID_SEG})*(?=[\\/]))*(?:${PATH_SEP}${PATH_SEG})?`;
// What ABS_PATH_RE cannot see: the rest of a path after <home> or <workspace> (with the rest of a spaced user name,
// "C:\Users\new user\…", that WIN_HOME_RE stops short of), a Windows drive path (C:\…, D:/…) and a UNC path
// (\\server\share\…, which needs the share separator so escaped text such as \\u0000 is left alone).
const LOCAL_PATH_RE = new RegExp(
  String.raw`((?:<home>|<workspace>)(?:(?: ${PATH_MID_SEG})+(?=[\\/]))?|\b[A-Za-z]:(?=[\\/])|\\\\${PATH_SEG}(?=\\))(${PATH_BODY})`,
  "gu",
);
const HTTP_URL_RE = /https?:\/\/[^\s)'"]+/giu;
// An address starts where a run of local-part characters starts (EMAIL_RE) or exactly where the previous address ended
// (EMAIL_AT_RE): "a@b.com%2Cc@d.org" holds two. No other start can match, and trying each one would rescan a long run
// with no "@" from every position.
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const EMAIL_AT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/uy;
const AUTH_HDR_RE = /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}\b/giu;
const SECRET_TOK_RE =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|phc_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16})\b/gu;
// A credential's name, what stands between it and its value, and a character of the value. A value ends where the next name
// starts that is set apart from its own value ("a_secret: b_token: <value>"), so that name is found with its value too.
// What a value goes on with after a mark ("<value>|token = <value>") is part of it when it has a digit.
const NAME = String.raw`[A-Za-z0-9_.-]{0,128}(?:api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|secret|token|password|passwd|pwd|credential|authorization|cookie)`;
const BETWEEN = String.raw`(?:\\{0,7}['"])?\s*[:=]\s*(?:\\{0,7}['"])?`;
const VALUE_CHAR = String.raw`(?!(?<![A-Za-z0-9_.-])${NAME}(?![:=](?!\\{0,7}['"])[^\s'",;])${BETWEEN}[^\s'",;]{4})[^\s'",;]`;
const KV_SECRET_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])(${NAME})(${BETWEEN})(?=[^\s'",;]{4})(?:${VALUE_CHAR})+(?:(?:(?<=[:=])\s{0,2}|\s{1,2}[:=]\s{0,2})\\?['"]?(?=[^\s'",;]*\d)(?:${VALUE_CHAR})+)*['"]?`,
  "giu",
);
const LINE_COL_RE = /:\d+:\d+/gu;
const SAFE_ERR_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/u;

/** Every address `/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g` would replace, in linear time. */
function redactEmails(text: string): string {
  let out = "";
  let last = 0;
  for (;;) {
    EMAIL_AT_RE.lastIndex = last;
    let match = regExpExec(EMAIL_AT_RE, text);
    if (match === null) {
      EMAIL_RE.lastIndex = last;
      match = regExpExec(EMAIL_RE, text);
    }
    if (match === null) return out + text.slice(last);
    out += `${text.slice(last, match.index)}<email>`;
    last = match.index + match[0].length;
  }
}

function replaceLiteralAll(input: string, needle: string, replacement: string): string {
  if (needle.length === 0) return input;
  return splitLiteral(input, needle).join(replacement);
}

/** What this scrubber's own secret rules find in a text: the values, without the name before them. */
function crashSecrets(text: string): Array<readonly [start: number, end: number]> {
  return [AUTH_HDR_RE, SECRET_TOK_RE, KV_SECRET_RE].flatMap((pattern) =>
    regExpMatchAll(text, pattern).map(
      ({ 0: match, 1: name = "", 2: between = "", index }) =>
        [index + name.length + between.length, index + match.length] as const,
    ),
  );
}

/**
 * Scrub secrets, credentials, emails, URLs, home directories, and local paths from arbitrary error text.
 */
export function scrubCrashText(text: string, options: CrashScrubOptions = {}): string {
  // The shared secret redaction every other egress uses (prefixed and JSON-quoted names, private keys, JWTs, token
  // shapes, URL credentials of any scheme) and the process's own credential values, before the path and URL scrubbing.
  // From the light telemetry entry point, so loading the crash path does not load all of @omega/core. It reads a bounded
  // window of the text, so every pattern below reads at most that much.
  let out = redactTelemetrySecrets(text, crashSecrets);

  const homeDir = options.homeDir ?? os.homedir();
  const workspaceRoot = options.workspaceRoot;

  if (workspaceRoot && workspaceRoot.length > 1) {
    const resolvedWs = path.resolve(workspaceRoot);
    out = replaceLiteralAll(out, resolvedWs, "<workspace>");
    out = replaceLiteralAll(out, splitLiteral(resolvedWs, "\\").join("/"), "<workspace>");
  }
  if (homeDir && homeDir.length > 1) {
    const resolvedHome = path.resolve(homeDir);
    out = replaceLiteralAll(out, resolvedHome, "<home>");
    out = replaceLiteralAll(out, splitLiteral(resolvedHome, "\\").join("/"), "<home>");
  }

  out = regExpReplace(out, UNIX_HOME_RE, "<home>");
  out = regExpReplace(out, WIN_HOME_RE, "<home>");

  out = regExpReplace(out, FILE_URL_RE, (match) => {
    const pkgIdx = match.indexOf("/packages/");
    if (pkgIdx !== -1) return `<repo>${match.slice(pkgIdx)}`;
    const nmIdx = match.indexOf("/node_modules/");
    if (nmIdx !== -1) return `<repo>${match.slice(nmIdx)}`;
    return "<file-url>";
  });

  out = regExpReplace(out, LOCAL_PATH_RE, (_match, root: string, body: string) => {
    const label = root.startsWith("<home>")
      ? "<home>"
      : root.startsWith("<workspace>")
        ? "<workspace>"
        : undefined;
    if (body.length === 0) return label ?? "<path>";
    const unified = splitLiteral(body, "\\").join("/");
    // Keep a package tail only when it is one path: a space in the kept part means the match ran on into the words and
    // paths after it (a space before it, as in "Program Files", is dropped with the rest of the prefix).
    const nmIdx = unified.indexOf("/node_modules/");
    const pkgIdx = unified.indexOf("/packages/");
    const tailIdx = nmIdx !== -1 ? nmIdx : pkgIdx;
    if (tailIdx !== -1 && unified.indexOf(" ", tailIdx) === -1)
      return `<repo>${unified.slice(tailIdx)}`;
    const locMatch = regExpExec(LOC_SUFFIX_RE, unified);
    return `${label === undefined ? "" : `${label}/`}<path>${locMatch ? `:${locMatch[1]}` : ""}`;
  });

  out = regExpReplace(out, ABS_PATH_RE, (full, absPath: string) => {
    const prefix = full.slice(0, full.length - absPath.length);
    const pkgIdx = absPath.indexOf("/packages/");
    if (pkgIdx !== -1) return `${prefix}<repo>${absPath.slice(pkgIdx)}`;
    const nmIdx = absPath.indexOf("/node_modules/");
    if (nmIdx !== -1) return `${prefix}<repo>${absPath.slice(nmIdx)}`;
    const locMatch = regExpExec(LOC_SUFFIX_RE, absPath);
    return `${prefix}<path>${locMatch ? `:${locMatch[1]}` : ""}`;
  });

  out = regExpReplace(out, HTTP_URL_RE, "<url>");
  out = redactEmails(out);
  out = regExpReplace(out, AUTH_HDR_RE, "[REDACTED_AUTH]");
  out = regExpReplace(out, SECRET_TOK_RE, "[REDACTED_SECRET]");
  out = regExpReplace(out, KV_SECRET_RE, "$1=[REDACTED]");

  return out;
}

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const UINT64_MASK = 0xffffffffffffffffn;

/**
 * 64-bit FNV-1a of the scrubbed crash signature, as 16 hex digits. The fingerprint only groups
 * identical crashes; it protects no secret and is never compared as a credential, so it uses a
 * plain non-cryptographic hash rather than a cryptographic digest.
 */
function crashFingerprintHex(source: string): string {
  let hash = FNV64_OFFSET;
  for (const byte of new TextEncoder().encode(source)) {
    hash = ((hash ^ BigInt(byte)) * FNV64_PRIME) & UINT64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

export function buildScrubbedCrashReport(
  error: unknown,
  options: CrashScrubOptions = {},
): ScrubbedCrashReport {
  const errObj = error instanceof Error ? error : undefined;
  const rawName = errObj?.name?.trim() || "Error";
  const errorName = regExpTest(SAFE_ERR_NAME_RE, rawName) ? rawName : "Error";
  const fullMessage = errObj?.message ?? (typeof error === "string" ? error : "Unknown error");
  const reportedMessage = withoutRefusalReasons(fullMessage);
  const rawMessage = reportedMessage.slice(0, MAX_RAW_CHARS);
  const errorMessage = scrubCrashText(rawMessage, options).slice(0, MAX_MESSAGE_CHARS);

  // The stack starts with the message. Swapping it whole keeps the frames; a stack that holds other text ends at the
  // heading, because a reason may look like a frame.
  const fullStack = errObj?.stack ?? `${errorName}: ${rawMessage}`;
  const reportedStack =
    reportedMessage === fullMessage
      ? fullStack
      : splitLiteral(fullStack, fullMessage).join(reportedMessage);
  const rawStack = withoutRefusalReasons(reportedStack).slice(0, MAX_RAW_CHARS);
  const scrubbedLines = splitLiteral(
    scrubCrashText(rawStack, options).replaceAll("\r\n", "\n"),
    "\n",
  ).slice(0, MAX_STACK_LINES);
  const stackTrace = scrubbedLines.join("\n").slice(0, MAX_STACK_CHARS);

  const topFrames = scrubbedLines
    .filter((line) => line.trim().startsWith("at "))
    .slice(0, 3)
    .map((line) => regExpReplace(line.trim(), LINE_COL_RE, ":L:C"));
  const fpSource = `${errorName}|${topFrames.length > 0 ? topFrames.join("|") : errorMessage.slice(0, 80)}`;
  const crashFingerprint = crashFingerprintHex(fpSource);

  return {
    errorName,
    errorMessage,
    stackTrace,
    crashFingerprint,
  };
}
