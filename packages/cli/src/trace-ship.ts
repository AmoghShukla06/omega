import { constants } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings, type TraceEvent } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { hasPrivateFilePermissions } from "./private-file-permissions.js";
import { ownField, regExpExec, regExpReplace, regExpTest } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile } from "./profile-token-file.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";
import {
  activeProfileConnection, bearerSource, boundedJson, jsonLine, RemoteError, RemoteStatusError, request, selectPair, serverUrl, UsageError, type ConnectionTier
} from "./runs-remote.js";
import { whenOf } from "./runs-cost.js";
import { checkRunTrace, TRACE_REMOTE_ENV, traceEventsFromStudioSpans } from "./trace-remote.js";
import { traceExportText } from "./trace-command.js";

/**
 * `omega trace ship`: send the traces of a window of Studio runs to an OTLP/HTTP collector (Jaeger, Tempo, Honeycomb,
 * Datadog, an OpenTelemetry Collector), as a cron or CI step. It reads the run list (GET /studio/v1/runs, newest first;
 * the window is cut here) and each run's spans (GET /studio/v1/runs/{id}/trace), converts them with the converter
 * `omega trace export --format otlp` uses, merges up to --batch runs' `resourceSpans` into one ExportTraceServiceRequest
 * and POSTs it as JSON. Nothing is added to the server.
 *
 * The window is on a run's createdAt. Without `--status`, only finished runs (succeeded, failed, cancelled) are shipped:
 * a run still queued, running, paused, waiting or interrupted is named as unfinished, not shipped and not a failure,
 * so a partial trace never stands in for the whole one. An explicit `--status` ships the runs it names.
 *
 * The endpoint is https, or http to a loopback host; a redirect is never followed. Headers come from a 0600 file
 * (`--header-file`, `Name: value` lines): their values, like the Studio bearer, are never printed or put on argv.
 * A batch is retried on 429, 502, 503, 504, a network error or a timeout (OTLP/HTTP's retryable set), honouring Retry-After.
 *
 * Exit codes: 0 every selected run shipped; 1 a batch failed or is unverified, spans were rejected, a run was skipped,
 * `--max-runs` cut the window (not with --dry-run), or a report line was withheld; 2 usage (before any request); 3 the
 * Studio server could not be read (never once the collector accepted a batch). `--dry-run` exits 1 on a run it would skip.
 */
export const TRACE_SHIP_USAGE =
  "omega trace ship --otlp-endpoint <url> [--header-file <path>] [--since <dur|iso>] [--until <dur|iso>] [--status <s>…] [--max-runs <n>] [--batch <n>] [--concurrency <n>] [--dry-run] [--json] [--timeout <s>] [--server <url> --token-file <path>]";

export interface TraceShipIo {
  readonly stdout?: (text: string) => void; readonly stderr?: (text: string) => void;
  /** The wait between tries of a batch, in milliseconds; a timer by default. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const CAP = 1048576, PAGE = 1000, MAX_PAGES = 2000, TRACE_MIB = 8, REQUEST_LIMIT = 4 * 1048576, ENVELOPE = "{\"resourceSpans\":[]}".length;
const MAX_RUNS_DEFAULT = 1000, MAX_RUNS_MAX = 20000, BATCH_DEFAULT = 10, BATCH_MAX = 50, CONCURRENCY_DEFAULT = 2, CONCURRENCY_MAX = 4;
const TIMEOUT_DEFAULT = 30, TIMEOUT_MAX = 3600, TRIES = 3, RETRY_AFTER_CAP_MS = 30_000, KEY_WIDTH = 160, NAMED = 20;
const HEADER_FILE_MAX = 16384, HEADERS_MAX = 32, ANSWER_CAP = 65536, MAX_SPANS = 10000, SHORT_VALUE = 8;
const STATUSES = ["queued", "running", "paused", "waiting", "interrupted", "succeeded", "failed", "cancelled"]; const READ_STATUSES = [...STATUSES, "refused"]; // plus `refused`, a run a refusal stopped (Studio's run status follows the workflow run's)
/** The finished run statuses (core's succeeded and failed, Studio's cancelled): a run in any other may still add spans. */
const FINISHED = ["succeeded", "failed", "cancelled"];
/** OTLP/HTTP's retryable answers; a network error or a timeout is retried too. */
const RETRYABLE = [429, 502, 503, 504];
const VALUE_OPTIONS = ["--otlp-endpoint", "--header-file", "--since", "--until", "--status", "--max-runs", "--batch", "--concurrency", "--timeout", "--server", "--token-file"];
const FLAG_OPTIONS = ["--dry-run", "--json"];
const REFUSED_HEADERS = ["host", "content-length", "content-type"];
/** Connection-specific headers fetch manages or refuses, and Content-Encoding: the body is always sent unencoded. */
const CONNECTION_HEADERS = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "expect", "content-encoding"];
const WITHHELD_NOTE = "(collector message withheld)", REPORT_WITHHELD = "report withheld";
/** The usage a missing --otlp-endpoint prints under its error line: the common flags, then the pointer to --help. */
const SHORT_USAGE = "usage: omega trace ship --otlp-endpoint <url> [--since <dur|iso>] [--dry-run] [--server <url> --token-file <path>] ...\nRun 'omega trace ship --help' for every option.\n";

/** `omega trace ship --help` (and -h): ship's own page, with what it does, every option's default, and examples. */
export const TRACE_SHIP_HELP = `omega trace ship — send Studio runs as OpenTelemetry traces to an OTLP/HTTP collector

  omega trace ship --otlp-endpoint <url> [--header-file <path>] [--since <dur|iso>] [--until <dur|iso>] [--status <s>…]
      [--max-runs <n>] [--batch <n>] [--concurrency <n>] [--dry-run] [--json] [--timeout <s>] [--server <url> --token-file <path>]

  --otlp-endpoint  collector URL; spans go to <url>/v1/traces when it has no path. https://, or http:// on loopback only
  --header-file    file of "Name: value" lines sent with each request (for example an API key header); chmod 600
  --since          default 1h; a duration such as 30m, 1h or 7d, or an ISO instant
  --until          default now; the same forms as --since
  --status         repeatable; default: finished runs only (${FINISHED.join(", ")})
  --max-runs       default ${MAX_RUNS_DEFAULT} (1 to ${MAX_RUNS_MAX})
  --batch          runs per request; default ${BATCH_DEFAULT} (1 to ${BATCH_MAX}), each request under 4 MiB
  --concurrency    runs read and batches sent at once; default ${CONCURRENCY_DEFAULT} (1 to ${CONCURRENCY_MAX})
  --timeout        seconds to wait on each request; default ${TIMEOUT_DEFAULT} (1 to ${TIMEOUT_MAX})
  --dry-run        read and convert every run, print the plan, send nothing
  --json           one JSON line per batch, then a summary line
  --server         with --token-file: the Studio server; default OMEGA_RUNS_SERVER with OMEGA_RUNS_TOKEN_FILE, then the active profile

Examples
  omega trace ship --otlp-endpoint http://127.0.0.1:4318 --since 1h --dry-run
  omega trace ship --otlp-endpoint https://otel.example.com --header-file ~/.otel-headers --since 24h

Exit codes: 0 every selected run shipped; 1 a batch failed, spans were rejected, a run was skipped or --max-runs cut the window;
2 usage; 3 the Studio server could not be read.

Every public command: omega help --all
`;

/** "1 batch", "2 batches". */
function plural(n: number, one: string, many: string): string { return `${n} ${n === 1 ? one : many}`; }
/** Two digits, zero-padded. */
function twoDigits(n: number): string { return String(n).padStart(2, "0"); }
/** An instant to the minute in UTC, as "2026-11-22 04:35Z"; only "04:35Z" when it falls on the same UTC day as `sameDayAs`. */
function minuteText(ms: number, sameDayAs?: number): string {
  const at = new Date(ms), dayOf = (d: Date) => `${d.getUTCFullYear()}-${twoDigits(d.getUTCMonth() + 1)}-${twoDigits(d.getUTCDate())}`;
  const clock = `${twoDigits(at.getUTCHours())}:${twoDigits(at.getUTCMinutes())}Z`;
  return sameDayAs !== undefined && dayOf(new Date(sameDayAs)) === dayOf(at) ? clock : `${dayOf(at)} ${clock}`;
}
/** A byte count as a person reads it: bytes under 1 KiB, else KiB or MiB to one decimal. */
function size(bytes: number): string {
  return bytes < 1024 ? plural(bytes, "byte", "bytes") : bytes < CAP ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / CAP).toFixed(1)} MiB`;
}

/** Why a batch failed: the class picks the final error line's next step. */
type FailureKind = "connect" | "closed" | "tls" | "timeout" | "network" | "http" | "redirect" | "unverified" | "request";
const CONNECT_CODES: ReadonlyArray<readonly [string, string]> = [
  ["ECONNREFUSED", "connection refused"], ["ENOTFOUND", "host not found"], ["EAI_AGAIN", "host not found"], ["EAI_NONAME", "host not found"],
  ["EAI_FAIL", "host not found"], ["EHOSTUNREACH", "host unreachable"], ["ENETUNREACH", "host unreachable"], ["EHOSTDOWN", "host unreachable"],
  ["ENETDOWN", "host unreachable"], ["ETIMEDOUT", "connection timed out"], ["UND_ERR_CONNECT_TIMEOUT", "connection timed out"]
];
const CLOSED_CODES = ["ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CLOSED"];
const TLS_CODE = /^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH|EPROTO(?![\s\S]))/;

/**
 * A fetch that threw, by class, naming the endpoint. undici rejects with "fetch failed" and the system error as its cause;
 * with several addresses tried at once the cause is an AggregateError whose first error carries the code. A timeout is
 * read from the request's own signal. Only a code of capitals, digits and underscores is ever printed.
 */
function networkFailure(error: unknown, timedOut: boolean, where: string, seconds: number): { kind: FailureKind; error: string } {
  if (timedOut) return { kind: "timeout", error: `timed out after ${seconds} s waiting for ${where}` };
  const cause = field(error, "cause");
  let code = field(cause, "code");
  const errors = field(cause, "errors");
  if (typeof code !== "string" && Array.isArray(errors)) for (const item of errors) { code = field(item, "code"); break; }
  const name = typeof code === "string" && regExpTest(/^[A-Z0-9_]{1,64}(?![\s\S])/, code) ? code : "";
  for (const [known, words] of CONNECT_CODES) if (name === known) return { kind: "connect", error: `could not connect to ${where} (${words})` };
  if (CLOSED_CODES.includes(name)) return { kind: "closed", error: `${where} closed the connection before answering` };
  if (name !== "" && regExpTest(TLS_CODE, name)) return { kind: "tls", error: `could not connect to ${where} (TLS handshake failed: ${name})` };
  return { kind: "network", error: `could not reach ${where} (network error${name === "" ? "" : `: ${name}`})` };
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " "); }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function count(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function date(value: unknown): value is string { return text(value) && Number.isFinite(Date.parse(value)); }
function integerOption(value: string | undefined, flag: string, min: number, max: number, fallback: number): number {
  requireValue(value === undefined || (regExpTest(/^\d{1,7}(?![\s\S])/, value) && Number(value) >= min && Number(value) <= max),
    `${flag} must be a base-10 integer from ${min} to ${max}.`);
  return value === undefined ? fallback : Number(value);
}
function first<T>(list: readonly T[], n: number): T[] {
  const out: T[] = [];
  for (const item of list) { if (out.length >= n) break; out.push(item); }
  return out;
}
function named(items: readonly string[]): string {
  const shown = first(items, NAMED);
  return `${shown.join(", ")}${items.length > shown.length ? `, and ${items.length - shown.length} more` : ""}`;
}
const timerSleep = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });

/**
 * The endpoint: https, or http to a loopback host, without credentials, query or fragment; the path defaults to /v1/traces.
 * `shown` is the collector as the user named it: its origin when the path was defaulted, else the whole URL.
 */
function endpointUrl(raw: string): { url: URL; shown: string } {
  let url: URL;
  try { url = serverUrl(raw); } catch { throw new UsageError("--otlp-endpoint must be an https:// URL (http:// only to 127.0.0.1, ::1 or localhost), without credentials, query or fragment."); }
  if (url.pathname === "/" || url.pathname === "") { url.pathname = "/v1/traces"; return { url, shown: url.origin }; }
  return { url, shown: url.href };
}

/**
 * The headers of a 0600 file of `Name: value` lines, and the values (for the redactor). A value is never in an error.
 * Read the readTextInputFile way (runs-remote.ts): stat first, so a FIFO or device is refused before an open could block
 * on it, then a nonblocking open re-checked on its handle, then a bounded read.
 */
async function readHeaderFile(path: string): Promise<{ headers: Array<[string, string]>; values: string[] }> {
  const unreadable = () => new UsageError("--header-file cannot be read.");
  const tooBig = `--header-file must be at most ${HEADER_FILE_MAX} bytes.`;
  const before = await stat(path).catch(() => { throw unreadable(); });
  requireValue(before.isFile(), "--header-file must be a regular file.");
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => { throw unreadable(); });
  let content: string;
  try {
    const info = await handle.stat();
    requireValue(info.isFile() && info.dev === before.dev && info.ino === before.ino, "--header-file must be a regular file.");
    requireValue(hasPrivateFilePermissions(info.mode), `--header-file ${printable(path)} must be readable by its owner only; run: chmod 600 ${printable(path)}`);
    requireValue(info.size <= HEADER_FILE_MAX, tooBig);
    const buffer = Buffer.alloc(HEADER_FILE_MAX + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    requireValue(length <= HEADER_FILE_MAX, tooBig);
    content = buffer.toString("utf8", 0, length);
  } finally { await handle.close(); }
  const headers: Array<[string, string]> = [], seen = new Set<string>(), values: string[] = [];
  const rows = content.split(/\r?\n/);
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (row.trim().length === 0 || row.trimStart().startsWith("#")) continue;
    const parts = regExpExec(/^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([^\r\n]*?)[ \t]*(?![\s\S])/, row);
    requireValue(parts !== null, `--header-file line ${index + 1} is not "Name: text" with an HTTP token name.`);
    const name = parts[1]!, value = parts[2]!;
    requireValue(!REFUSED_HEADERS.includes(name.toLowerCase()), `--header-file line ${index + 1}: the Host, Content-Length and Content-Type headers are set by omega and cannot be given.`);
    requireValue(!CONNECTION_HEADERS.includes(name.toLowerCase()),
      `--header-file line ${index + 1}: connection-specific headers (Connection, Keep-Alive, Proxy-Connection, Transfer-Encoding, Upgrade, TE, Trailer, Expect) and Content-Encoding cannot be given; the body is sent unencoded.`);
    // What fetch can send: visible ASCII, space, or a Latin-1 byte (obs-text); never a control character or wider text.
    requireValue(regExpTest(/^[\x20-\x7e\x80-\xff]+(?![\s\S])/, value),
      `--header-file line ${index + 1}: the header text must be non-empty visible ASCII or Latin-1 characters, without control characters.`);
    requireValue(!seen.has(name.toLowerCase()), `--header-file line ${index + 1}: a header is given twice.`);
    seen.add(name.toLowerCase()); headers.push([name, value]); values.push(value);
  }
  requireValue(headers.length <= HEADERS_MAX, `--header-file holds at most ${HEADERS_MAX} headers.`);
  return { headers, values };
}

/** A Retry-After header: whole seconds or an HTTP date, capped; undefined when absent or unreadable. */
function retryAfterMs(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  const ms = regExpTest(/^\d{1,9}(?![\s\S])/, trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - now;
  return Number.isFinite(ms) ? Math.min(RETRY_AFTER_CAP_MS, Math.max(0, ms)) : undefined;
}

interface Listed { readonly id: string; readonly traceId: string | undefined; readonly createdAt: string }
interface Converted { readonly id: string; readonly resource: string; readonly spans: number; readonly bytes: number }
interface Skipped { readonly run: string; readonly reason: string }
interface Batch { readonly runs: Converted[]; readonly spans: number; readonly body: string }
interface ShipRow {
  readonly batch: number; readonly runs: number; readonly spans: number; readonly bytes: number; readonly httpStatus?: number | null; readonly attempts?: number;
  readonly rejectedSpans?: number; readonly note?: string; readonly error?: string;
}
interface Sent { status: number | undefined; attempts: number; rejected: number; error: string | undefined; note: string | undefined; kind?: FailureKind }

function validListRow(value: unknown): boolean {
  const traceId = field(value, "traceId");
  return text(field(value, "id")) && READ_STATUSES.includes(field(value, "status") as string) && date(field(value, "createdAt")) && (traceId === undefined || typeof traceId === "string");
}

export async function traceShipCommand(args: readonly string[], io: TraceShipIo = {}): Promise<number> {
  const stdout = (Object.hasOwn(io, "stdout") ? io.stdout : undefined) ?? ((chunk: string) => void process.stdout.write(chunk));
  const stderr = (Object.hasOwn(io, "stderr") ? io.stderr : undefined) ?? ((chunk: string) => void process.stderr.write(chunk));
  const sleep = (Object.hasOwn(io, "sleep") ? io.sleep : undefined) ?? timerSleep;
  let spellings: readonly string[] = [], secrets: RegExp | undefined, longSecrets: RegExp | undefined, guard: RegExp | undefined;
  let bearerOnly: RegExp | undefined, bearerSpellings: readonly string[] = [], shortValue = false, withheld = false;
  /** Server-sourced text (run ids, the collector's message): the bearer and every header value redacted, whatever its length. */
  const redact = (s: string) => secrets ? regExpReplace(maskKnownSecretSpellings(s, spellings), secrets, "[redacted]") : s;
  /**
   * The report's own words (and JSON keys): the bearer and every header value of 8 or more characters redacted. A shorter
   * value would match ordinary words ("runs"), so it is redacted from server text only, and collector text is withheld.
   */
  const redactLong = (s: string) => longSecrets ? regExpReplace(maskKnownSecretSpellings(s, spellings), longSecrets, "[redacted]") : s;
  const human = (s: string, width = KEY_WIDTH) => cutForDisplay(printable(maskForDisplay(redact(s))), width);
  const plain = (s: string, width = KEY_WIDTH) => cutForDisplay(printable(maskForDisplay(redactLong(s))), width);
  /** Report lines, each replaced by "report withheld" (exit 1) when it would still carry a credential of 8+ characters. */
  const guarded = (lines: readonly string[], json: boolean) => lines.map((line) => {
    if (guard === undefined || !regExpTest(guard, line)) return line;
    withheld = true;
    return json ? `${JSON.stringify({ error: REPORT_WITHHELD })}\n` : `${REPORT_WITHHELD}\n`;
  }).join("");
  // The page is answered before anything is read: no environment, file or server.
  if (args.some((arg) => arg === "--help" || arg === "-h")) { stdout(TRACE_SHIP_HELP); return 0; }
  let usage = false, accepted = false, showUsage = false;
  try {
    const options = new Map<string, string>(), statuses: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      requireValue(arg.startsWith("-"), `omega trace ship takes no argument ${human(arg)}.`);
      requireValue(FLAG_OPTIONS.includes(arg) || VALUE_OPTIONS.includes(arg), `Unknown option ${human(arg)} for omega trace ship.`);
      if (FLAG_OPTIONS.includes(arg)) { requireValue(!options.has(arg), `${arg} must not be repeated.`); options.set(arg, "true"); continue; }
      const value = args[++i];
      requireValue(value !== undefined && value.length > 0 && !(value.startsWith("--") && (VALUE_OPTIONS.includes(value) || FLAG_OPTIONS.includes(value))), `Missing value for ${arg}.`);
      if (arg === "--status") { statuses.push(value); continue; }
      requireValue(!options.has(arg), `${arg} must not be repeated.`);
      options.set(arg, value);
    }
    const endpointRaw = options.get("--otlp-endpoint");
    showUsage = endpointRaw === undefined;
    requireValue(endpointRaw !== undefined, "--otlp-endpoint is required: the OTLP/HTTP collector to send traces to, for example https://otel.example.com");
    const { url: endpoint, shown } = endpointUrl(endpointRaw);
    requireValue(statuses.every((status) => STATUSES.includes(status) || status === "waiting_for_input"), `--status must be one of ${STATUSES.join(", ")} or waiting_for_input.`);
    const serverStatus = [...new Set(statuses.map((status) => status === "waiting_for_input" ? "waiting" : status))].join(",");
    const maxRuns = integerOption(options.get("--max-runs"), "--max-runs", 1, MAX_RUNS_MAX, MAX_RUNS_DEFAULT);
    const batchSize = integerOption(options.get("--batch"), "--batch", 1, BATCH_MAX, BATCH_DEFAULT);
    const concurrency = integerOption(options.get("--concurrency"), "--concurrency", 1, CONCURRENCY_MAX, CONCURRENCY_DEFAULT);
    const timeoutMs = integerOption(options.get("--timeout"), "--timeout", 1, TIMEOUT_MAX, TIMEOUT_DEFAULT) * 1000;
    const dryRun = options.has("--dry-run"), asJson = options.has("--json");
    const now = Date.now();
    const sinceMs = whenOf(options.get("--since") ?? "1h", "--since", now);
    const until = options.has("--until") ? whenOf(options.get("--until")!, "--until", now) : now;
    requireValue(sinceMs < until, "--since must be before --until.");
    const window = { since: new Date(sinceMs).toISOString(), until: new Date(until).toISOString() };
    const headerFile = options.get("--header-file");
    const extra = headerFile === undefined ? { headers: [] as Array<[string, string]>, values: [] as string[] } : await readHeaderFile(headerFile);

    const envServer = env("OMEGA_RUNS_SERVER"), envFile = env("OMEGA_RUNS_TOKEN_FILE");
    const flagged = options.has("--server") || options.has("--token-file");
    // `trace list|get|export` read OMEGA_TRACES_*; ship reads the runs connection. With the trace pair set and OMEGA_RUNS_SERVER
    // not, the active profile may name another Studio server: refuse rather than ship that server's runs.
    requireValue(flagged || envServer !== undefined || (env(TRACE_REMOTE_ENV.server) === undefined && env(TRACE_REMOTE_ENV.tokenFile) === undefined),
      `omega trace ship reads the runs connection, not ${TRACE_REMOTE_ENV.server} or ${TRACE_REMOTE_ENV.tokenFile}: set OMEGA_RUNS_SERVER with OMEGA_RUNS_TOKEN_FILE, or pass --server with --token-file.`);
    const flagTier: ConnectionTier = { source: "flags", server: options.get("--server"), file: options.get("--token-file") };
    const envTier: ConnectionTier = { source: "environment", server: envServer, file: envFile };
    let tiers: ConnectionTier[] = flagged ? [flagTier] : [envTier], profileHomes: Awaited<ReturnType<typeof activeProfileConnection>>["profileHomes"] = [];
    if (!flagged && envServer === undefined) {
      const profile = activeProfileConnection(envFile === undefined);
      profileHomes = profile.profileHomes;
      const connection = profile.connection;
      tiers = [envTier, { source: "profile", server: connection !== undefined && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") : undefined,
        file: connection !== undefined && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined }];
    }
    const { raw, tokenFile, source } = selectPair(tiers, false, "a run");
    const url = serverUrl(raw);
    let token: string;
    try { token = (source === "profile" ? await readProfileTokenFile(tokenFile, { profileHomes }) : await readFile(tokenFile, "utf8")).trim(); }
    catch (error) {
      if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
      if (source !== "profile" && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(source === "flags" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"));
      throw error;
    }
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    // Every header value is registered, whatever its length: whole and, past an auth scheme word ("Bearer abc"), by its
    // credential part. All of them are redacted from server-sourced text. One under 8 characters would also match the
    // report's own words, so the final guard and JSON keys use only the longer ones, and while any value is short the
    // collector's free text (partialSuccess.errorMessage) is never printed.
    const hidden = [...new Set([token, ...extra.values.flatMap((value) => [value, ...(regExpTest(/^[A-Za-z]+ \S/, value) ? [regExpReplace(value, /^[A-Za-z]+ +/, "")] : [])])])]
      .sort((a, b) => b.length - a.length);
    const long = hidden.filter((value) => value.length >= SHORT_VALUE);
    shortValue = long.length < hidden.length;
    spellings = secretValueSpellings(hidden);
    bearerSpellings = secretValueSpellings([token]);
    bearerOnly = new RegExp(bearerSource(token), "g");
    secrets = new RegExp(hidden.map(bearerSource).join("|"), "g");
    longSecrets = new RegExp(long.map(bearerSource).join("|"), "g");
    guard = new RegExp(long.map(bearerSource).join("|"));
    usage = true; // Everything past here is about a server: a Studio failure is exit 3.
    const path = regExpReplace(regExpReplace(url.pathname, /\/+$/, ""), /\/studio\/v1$/, "");
    const studioUrl = (suffix: string) => { const next = new URL(url); next.pathname = `${path}/studio/v1/${suffix}`; return next; };

    // 1. The window's runs, newest first: stop at the first row older than the window. Without --status, only finished
    // runs are selected; the window's unfinished ones are named, never shipped as a partial trace.
    const selected: Listed[] = [], unfinished: string[] = [], scanned = new Set<string>(), finishedOnly = statuses.length === 0;
    let offset = 0, truncated = false, finished = false, ordered = true, previous: number | undefined, lastTotal: number | undefined;
    for (let pages = 0; !finished; pages++) {
      if (pages >= MAX_PAGES) throw new RemoteError("The server's run list did not end.");
      const pageUrl = studioUrl("runs");
      if (serverStatus.length > 0) pageUrl.searchParams.set("status", serverStatus);
      pageUrl.searchParams.set("limit", String(PAGE)); pageUrl.searchParams.set("offset", String(offset));
      const answer = await request(pageUrl, token, { noun: "Run list", timeoutMs });
      const rows = field(answer, "runs"), next = field(answer, "nextOffset"), total = field(answer, "total");
      if (!(boundedJson(answer) && Array.isArray(rows) && rows.length <= PAGE && rows.every(validListRow) && count(total) && (next === null || count(next)))) throw new RemoteError("Invalid run list response.");
      // Rows that left the list (or the --status set) since the last page moved every later row up: re-read from the page
      // boundary that many rows back, so none is skipped. Rows already read are passed over below.
      if (lastTotal !== undefined && total < lastTotal && offset > 0) {
        offset = Math.max(0, offset - (lastTotal - total)); lastTotal = total;
        continue;
      }
      lastTotal = total;
      for (const item of rows) {
        const created = Date.parse(field(item, "createdAt") as string), id = field(item, "id") as string;
        // A row read on an earlier page (rows moved down as runs were added, or a re-read) is passed over, and does not
        // count against the newest-first order.
        if (scanned.has(id)) continue;
        scanned.add(id);
        if (previous !== undefined && created > previous) ordered = false;
        previous = created;
        if (created < sinceMs) { if (ordered) { finished = true; break; } continue; }
        if (created >= until) continue;
        if (finishedOnly && !FINISHED.includes(field(item, "status") as string)) { unfinished.push(human(id)); continue; }
        if (selected.length >= maxRuns) { truncated = true; finished = true; break; }
        const traceId = field(item, "traceId");
        selected.push({ id, traceId: typeof traceId === "string" ? traceId : undefined, createdAt: field(item, "createdAt") as string });
      }
      if (finished || next === null) break;
      if (next <= offset) throw new RemoteError("Invalid run list response: the next offset did not advance.");
      offset = next;
    }

    // 2. Each run's spans, read and converted a bounded number at a time. A run that cannot be shipped is named, never dropped.
    const skipped: Skipped[] = [], converted: Array<Converted | undefined> = new Array<Converted | undefined>(selected.length).fill(undefined);
    let cursor = 0;
    const skip = (id: string, reason: string) => { skipped.push({ run: human(id), reason }); };
    const reader = async (): Promise<void> => {
      for (;;) {
        const index = cursor++;
        if (index >= selected.length) return;
        const run = selected[index]!;
        // An id that is a dot segment, or holds a slash, would address another path once the URL is built: never asked for.
        if (run.id === "." || run.id === ".." || run.id.includes("/")) { skip(run.id, "its id cannot be read by path"); continue; }
        let answer: unknown, trace: ReturnType<typeof checkRunTrace>;
        // A refused token, or a server that cannot be reached, is the Studio server being unreadable (exit 3), not one run's problem.
        try { answer = await request(studioUrl(`runs/${encodeURIComponent(run.id)}/trace`), token, { noun: "Run trace", timeoutMs, maxBytes: TRACE_MIB * CAP }); }
        catch (error) {
          if (error instanceof RemoteStatusError ? (error.status === 401 || error.status === 403) : !(error instanceof RemoteError || error instanceof SyntaxError)) throw error;
          skip(run.id, "its trace could not be read"); continue;
        }
        // More spans than one trace read holds: its own reason, since the run can never be shipped whole.
        const served = field(answer, "spans");
        if (field(answer, "runId") === run.id && Array.isArray(served) && served.length > MAX_SPANS) { skip(run.id, `its trace has over ${MAX_SPANS} spans, more than one read holds`); continue; }
        try { trace = checkRunTrace(answer, run.id); } catch { skip(run.id, "its trace could not be read"); continue; }
        const traceId = trace.traceId ?? run.traceId;
        if (traceId === undefined || traceId === "") { skip(run.id, "it has no trace id (not started)"); continue; }
        if (trace.spans.length === 0) { skip(run.id, "it has no spans"); continue; }
        // The bearer is redacted from what the server sent before the spans are converted.
        const clean = JSON.parse(regExpReplace(maskKnownSecretSpellings(JSON.stringify({ traceId, spans: trace.spans }), bearerSpellings), bearerOnly!, "[redacted]")) as unknown;
        const cleanTraceId = field(clean, "traceId"), cleanSpans = field(clean, "spans");
        let events: TraceEvent[];
        try {
          if (typeof cleanTraceId !== "string" || !Array.isArray(cleanSpans)) throw new TypeError("unreadable spans");
          events = traceEventsFromStudioSpans(run.id, cleanTraceId, cleanSpans as Record<string, unknown>[]);
          const resources = field(JSON.parse(traceExportText(events, "otlp")) as unknown, "resourceSpans");
          if (!Array.isArray(resources) || resources.length === 0) throw new TypeError("no resourceSpans");
          // The converter writes one resourceSpans entry per call, one span per event.
          const resource = resources.map((item) => JSON.stringify(item)).join(","), spans = events.length;
          const bytes = Buffer.byteLength(resource, "utf8");
          if (bytes + ENVELOPE > REQUEST_LIMIT) { skip(run.id, `its trace is ${bytes} bytes, above the 4 MiB request limit`); continue; }
          converted[index] = { id: run.id, resource, spans, bytes };
        } catch { skip(run.id, "its spans cannot be converted to OTLP"); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, selected.length)) }, () => reader()));

    // 3. Batches: up to --batch runs, each request under 4 MiB.
    const batches: Batch[] = [];
    let current: Converted[] = [], currentBytes = ENVELOPE;
    const flush = () => {
      if (current.length === 0) return;
      batches.push({ runs: current, spans: current.reduce((sum, run) => sum + run.spans, 0), body: `{"resourceSpans":[${current.map((run) => run.resource).join(",")}]}` });
      current = []; currentBytes = ENVELOPE;
    };
    for (const run of converted) {
      if (run === undefined) continue;
      if (current.length >= batchSize || currentBytes + run.bytes + 1 > REQUEST_LIMIT) flush();
      current.push(run); currentBytes += run.bytes + 1;
    }
    flush();

    // 4. Send, a bounded number at a time, each batch with up to three tries.
    const sent: Array<Sent | undefined> = new Array<Sent | undefined>(batches.length).fill(undefined);
    const headers: Record<string, string> = { ...Object.fromEntries(extra.headers), "content-type": "application/json" };
    /** A 2xx answer: partialSuccess read from at most 64 KiB of it. One cut off, or over the cap, leaves the batch unverified. */
    const acknowledgement = async (response: Response, status: number, attempt: number): Promise<Sent> => {
      const unverified = (why: string): Sent => ({ status, attempts: attempt, rejected: 0, note: undefined, kind: "unverified",
        error: `${why}, so its partial success could not be read; the batch is unverified` });
      let text: string | undefined;
      try { text = await readLimited(response); } catch { return unverified("the collector's acknowledgement could not be read to its end"); }
      if (text === undefined) return unverified(`the collector's acknowledgement is over ${ANSWER_CAP / 1024} KiB`);
      let rejected = 0, note: string | undefined;
      try {
        // An empty answer, or one without partialSuccess, is full success.
        const answer = JSON.parse(text || "{}") as unknown, partial = field(answer, "partialSuccess");
        const spans = field(partial, "rejectedSpans"), message = field(partial, "errorMessage");
        // Absent or null is none; a whole number (a number, or the string proto3 JSON uses for int64) is that many; anything else is at least one.
        rejected = spans === undefined || spans === null ? 0 : typeof spans === "number" && count(spans) ? spans
          : typeof spans === "string" && regExpTest(/^\d{1,15}(?![\s\S])/, spans) ? Number(spans) : 1;
        if (typeof message === "string" && message.length > 0) note = shortValue ? WITHHELD_NOTE : human(message, 200);
      } catch { /* a whole acknowledgement that is not JSON still accepted the batch */ }
      return { status, attempts: attempt, rejected, error: undefined, note };
    };
    const post = async (body: string): Promise<Sent> => {
      let waitMs = 1000, last: Sent = { status: undefined, attempts: 0, rejected: 0, error: "not sent", note: undefined };
      for (let attempt = 1; attempt <= TRIES; attempt++) {
        let retryHeader: string | null = null, outgoing: Request;
        const signal = AbortSignal.timeout(timeoutMs);
        // A request fetch cannot build (such as a header it refuses) fails the same way every time: never retried.
        try { outgoing = new Request(endpoint, { method: "POST", headers, body, redirect: "manual", signal }); }
        catch { return { status: undefined, attempts: attempt, rejected: 0, note: undefined, kind: "request", error: "the request could not be built from --header-file" }; }
        try {
          const response = await fetch(outgoing);
          const status = response.status;
          retryHeader = response.headers.get("retry-after");
          if (status >= 200 && status < 300) {
            accepted = true;
            return await acknowledgement(response, status, attempt);
          }
          await response.body?.cancel().catch(() => undefined);
          const redirect = status >= 300 && status < 400;
          last = { status, attempts: attempt, rejected: 0, note: undefined, kind: redirect ? "redirect" : "http",
            error: `the collector at ${endpoint.href} answered HTTP ${status}${redirect ? "; redirects are refused" : ""}` };
          if (!RETRYABLE.includes(status)) return last;
        } catch (error) {
          last = { status: undefined, attempts: attempt, rejected: 0, note: undefined, ...networkFailure(error, signal.aborted, endpoint.href, timeoutMs / 1000) };
        }
        if (attempt < TRIES) { await sleep(retryAfterMs(retryHeader, Date.now()) ?? waitMs); waitMs *= 2; }
      }
      return last;
    };
    let nextBatch = 0;
    const sender = async (): Promise<void> => {
      for (;;) {
        const index = nextBatch++;
        if (index >= batches.length) return;
        sent[index] = await post(batches[index]!.body);
      }
    };
    if (!dryRun) await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, batches.length)) }, () => sender()));

    // 5. Report.
    let shipped = 0, spansSent = 0, rejected = 0, failedBatches = 0;
    const rows = batches.map((batch, index): ShipRow => {
      const result = sent[index], bytes = Buffer.byteLength(batch.body, "utf8");
      if (dryRun) return { batch: index + 1, runs: batch.runs.length, spans: batch.spans, bytes };
      const ok = result !== undefined && result.error === undefined;
      if (ok) { shipped += batch.runs.length; spansSent += batch.spans; rejected += result.rejected; } else failedBatches += 1;
      return { batch: index + 1, runs: batch.runs.length, spans: batch.spans, bytes, httpStatus: result?.status ?? null, attempts: result?.attempts ?? 0,
        ...(result !== undefined && result.rejected > 0 ? { rejectedSpans: result.rejected } : {}), ...(result?.note === undefined ? {} : { note: result.note }),
        ...(result?.error === undefined ? {} : { error: result.error }) };
    });
    const planned = batches.reduce((sum, batch) => sum + batch.runs.length, 0);
    const plannedSpans = batches.reduce((sum, batch) => sum + batch.spans, 0);
    const summary = { scanned: selected.length, ...(dryRun ? { planned, batches: batches.length, spans: plannedSpans } : { shipped, spansSent, rejected, failedBatches }),
      skipped: skipped.map((item) => ({ run: item.run, reason: item.reason })), unfinished, truncated, dryRun, window };
    const truncatedNote = `Truncated: only the newest ${plural(selected.length, "run", "runs")} of the window were read (--max-runs ${maxRuns}); older runs were not shipped.`;
    const unfinishedNote = `${plural(unfinished.length, "run in the window has", "runs in the window have")} not finished; not shipped. Ship them in a later window once they end.`;
    // The collector as the user named it, and the batches in words ("1 batch", "2 batches").
    const where = plain(shown, 1000), batchCount = plural(batches.length, "batch", "batches");
    /** One stderr line when a batch failed: what happened, then the next step for the first failed batch's cause. */
    const failureLine = (): string | undefined => {
      const failed = sent.find((result) => result !== undefined && result.error !== undefined);
      if (dryRun || failedBatches === 0 || failed === undefined) return undefined;
      const status = failed.status ?? 0;
      const http = failed.kind === "http";
      const next =
        failed.kind === "timeout" ? `The collector at ${where} did not answer within ${timeoutMs / 1000} s; check that it is up, or raise --timeout.`
        : failed.kind === "tls" ? `Check that ${where} serves a TLS certificate this machine trusts.`
        : failed.kind === "redirect" ? "Point --otlp-endpoint at the URL the collector redirects to; redirects are not followed."
        : http && (status === 404 || status === 405) ? `Check the --otlp-endpoint path: spans were sent to ${plain(endpoint.href, 1000)}.`
        : http && (status === 401 || status === 403) ? "Check the collector credentials in --header-file."
        : http && status === 413 ? "Lower --batch to send smaller requests."
        : http && status !== 429 && status < 500 ? "The collector refused the batch; its logs give the reason."
        : http ? "Re-run the same window to retry; the collector's logs give the reason."
        : failed.kind === "unverified" ? "The collector took the batch but its answer could not be read; re-running the window may send those spans twice."
        : failed.kind === "request" ? "Check the headers in --header-file."
        : `Is an OTLP/HTTP collector listening at ${where}? Run with --dry-run to check the selection without sending.`;
      const what = shipped === 0 ? `nothing was shipped: ${failedBatches} of ${batchCount} failed.`
        : `${failedBatches} of ${batchCount} failed; ${shipped} of ${plural(selected.length, "run", "runs")} shipped.`;
      return `error: ${what} ${next}\n`;
    };
    if (asJson) {
      stdout(guarded([...rows.map((row) => jsonLine(row, token, redactLong)), jsonLine({ summary }, token, redactLong)], true));
      const notes: string[] = [];
      if (truncated) notes.push(`${truncatedNote}\n`);
      if (unfinished.length > 0) notes.push(`${unfinishedNote}\n`);
      if (skipped.length > 0) notes.push(`${plural(skipped.length, "run", "runs")} skipped: ${named(skipped.map((item) => `${item.run} (${item.reason})`))}.\n`);
      const failure = failureLine();
      if (failure !== undefined) notes.push(failure);
      if (notes.length > 0) stderr(guarded(notes, false));
    } else {
      const out: string[] = [];
      for (const row of rows) {
        const attempts = row.attempts ?? 0, counts = `batch ${row.batch}: ${plural(row.runs, "run", "runs")}, ${plural(row.spans, "span", "spans")}`;
        if (row.error !== undefined) {
          // An HTTP failure names its status in its own words; an unverified 2xx gets the status after them.
          const status = row.httpStatus === null || row.httpStatus === undefined || row.error.includes(`HTTP ${row.httpStatus}`) ? "" : ` (HTTP ${row.httpStatus})`;
          out.push(`${counts}: failed after ${attempts} ${attempts === 1 ? "try" : "tries"}: ${plain(row.error, 1000)}${status}\n`);
          continue;
        }
        const state = row.httpStatus !== undefined
          ? `HTTP ${row.httpStatus}${row.rejectedSpans === undefined ? "" : `, ${plural(row.rejectedSpans, "span", "spans")} rejected${row.note === undefined ? "" : ` (${row.note})`}`}`
          : size(row.bytes);
        out.push(`${counts}, ${state}\n`);
      }
      for (const item of first(skipped, NAMED)) out.push(`skipped ${item.run}: ${item.reason}\n`);
      if (skipped.length > NAMED) out.push(`and ${skipped.length - NAMED} more skipped\n`);
      if (unfinished.length > 0) out.push(`${unfinishedNote}\n`);
      if (truncated) out.push(`${truncatedNote}\n`);
      const totalBytes = rows.reduce((sum, row) => sum + row.bytes, 0), skippedRuns = `${plural(skipped.length, "run", "runs")} skipped`;
      if (selected.length === 0) {
        // No run was selected, so there is no batch: the sender above made no request, and a dry run never sends.
        const sinceText = options.get("--since") ?? "1h";
        const relative = !options.has("--until") && regExpTest(/^[1-9]\d{0,5}[mhd](?![\s\S])/, sinceText);
        const which = finishedOnly ? "finished runs" : `runs with status ${[...new Set(statuses)].join(" or ")}`;
        const studioShown = plain(`${url.origin}${path}`, 1000);
        out.push(`No ${which} on ${studioShown} between ${minuteText(sinceMs)} and ${minuteText(until, sinceMs)}${relative ? ` (last ${plain(sinceText)})` : ""};`
          + " nothing was sent and the collector was not contacted.\n");
        // --since 24h only when it widens the window; a window already a day or more back gets the generic step.
        out.push(`Widen the window with ${now - 86_400_000 < sinceMs ? "--since 24h" : "an earlier --since"}; --dry-run shows the batches before sending.\n`);
      } else out.push(dryRun
        ? `Dry run (nothing sent): would ship ${plural(planned, "run", "runs")} (${plural(plannedSpans, "span", "spans")}, ${size(totalBytes)}) in ${batchCount} to ${where}; ${skippedRuns}.\n`
        : `Shipped ${shipped} of ${plural(selected.length, "run", "runs")} (${spansSent} of ${plural(plannedSpans, "span", "spans")}) to ${where}`
          + `${failedBatches > 0 ? `; ${failedBatches} of ${batchCount} failed` : ""}${rejected > 0 ? `; ${plural(rejected, "span", "spans")} rejected` : ""}`
          + `${skipped.length > 0 ? `; ${skippedRuns}` : ""}.\n`);
      stdout(guarded(out, false));
      const failure = failureLine();
      if (failure !== undefined) stderr(guarded([failure], false));
    }
    // A dry run exits as the real ship would on what it can know: a run it would skip fails it. A --max-runs cut does not.
    if (dryRun) return skipped.length > 0 || withheld ? 1 : 0;
    return failedBatches > 0 || rejected > 0 || skipped.length > 0 || truncated || withheld ? 1 : 0;
  } catch (error) {
    const isUsage = error instanceof UsageError;
    const message = isUsage || error instanceof RemoteError ? error.message : "Run request failed, timed out, or returned invalid JSON; check the connection and token file.";
    stderr(`error: ${plain(message, 2000)}\n`);
    // A missing required flag: the usage on its own line, under the one-line error.
    if (isUsage && showUsage) stderr(SHORT_USAGE);
    // Once the collector accepted a batch, a later failure is never "the Studio server could not be read".
    return isUsage || !usage ? 2 : accepted ? 1 : 3;
  }
}

/** The text of a collector's answer, or undefined when it is over 64 KiB. Throws when the answer is cut off. */
async function readLimited(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
  if (!reader) return "";
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > ANSWER_CAP) { await reader.cancel(); return undefined; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}
