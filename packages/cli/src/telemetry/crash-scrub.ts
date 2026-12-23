/**
 * @module telemetry/crash-scrub
 *
 * Builds crash reports, which hold no text of the error, with a deterministic fingerprint. Also scrubs other error text
 * of home directories, workspace paths, arbitrary local paths, URLs, email addresses, and API keys/tokens.
 */
import os from "node:os";
import path from "node:path";
import { ownField, regExpExec, regExpReplace, splitLiteral } from "../own-fields.js";
import { type CrashFacts, crashFacts, storedCrashFacts } from "./crash-frames.js";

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

const UNIX_HOME_RE = /\/(?:Users|home)\/[^\s/:'")]+/gu;
const WIN_HOME_RE = /[A-Za-z]:\\Users\\[^\s\\:'")]+/gu;
const FILE_URL_RE = /file:\/\/[^\s)'"]+/gu;
const ABS_PATH_RE = /(?:^|[\s(:'"])((?:\/[A-Za-z0-9._-]+){2,}(?::\d+(?::\d+)?)?)/gu;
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
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const AUTH_HDR_RE = /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}\b/giu;
const SECRET_TOK_RE =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|phc_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16})\b/gu;
const KV_SECRET_RE =
  /\b(api[_-]?key|secret|token|password|passwd|authorization)\s*[:=]\s*['"]?[^\s'",;]{4,}['"]?/giu;

function replaceLiteralAll(input: string, needle: string, replacement: string): string {
  if (needle.length === 0) return input;
  return splitLiteral(input, needle).join(replacement);
}

/**
 * Scrub secrets, credentials, emails, URLs, home directories, and local paths from arbitrary error text.
 */
export function scrubCrashText(text: string, options: CrashScrubOptions = {}): string {
  let out = text;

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
  out = regExpReplace(out, EMAIL_RE, "<email>");
  out = regExpReplace(out, AUTH_HDR_RE, "[REDACTED_AUTH]");
  out = regExpReplace(out, SECRET_TOK_RE, "[REDACTED_SECRET]");
  out = regExpReplace(out, KV_SECRET_RE, "$1=[REDACTED]");

  return out;
}

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const UINT64_MASK = 0xffffffffffffffffn;

/**
 * 64-bit FNV-1a of the crash signature, as 16 hex digits. The fingerprint only groups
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

function reportOf(facts: CrashFacts): ScrubbedCrashReport {
  return {
    errorName: facts.name,
    errorMessage: facts.message,
    stackTrace: facts.stack,
    crashFingerprint: crashFingerprintHex(facts.signature),
  };
}

/** The report of a crash. No text of the error is in it: see crash-frames.ts. */
export function buildScrubbedCrashReport(
  error: unknown,
  _options: CrashScrubOptions = {},
): ScrubbedCrashReport {
  return reportOf(crashFacts(error));
}

/** The properties of a crash event from the queue file, without the texts that an older version put in it. */
export function cleanStoredCrash(
  properties: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const report = reportOf(
    storedCrashFacts(
      ownField(properties, "error_name"),
      ownField(properties, "error_message"),
      ownField(properties, "stack_trace"),
    ),
  );
  return {
    ...properties,
    error_name: report.errorName,
    error_message: report.errorMessage,
    stack_trace: report.stackTrace,
    crash_fingerprint: report.crashFingerprint,
  };
}
