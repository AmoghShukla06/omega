import type { JsonObject } from "@omega/core";

import { credentialSafeUrlOriginAndPath } from "./credential-safe-url.js";
import { regExpExec, regExpReplace } from "./own-fields.js";

/** Protocol tag of a console result. */
export const OMEGA_BROWSER_CONSOLE_PROTOCOL = "omega-browser-console/v0" as const;
/** Protocol tag of a network result. */
export const OMEGA_BROWSER_NETWORK_PROTOCOL = "omega-browser-network/v0" as const;
/** Console messages one tab keeps; the oldest are dropped first. */
export const OMEGA_BROWSER_CONSOLE_BUFFER_MESSAGES = 200;
/** Network requests one tab keeps; the oldest are dropped first. */
export const OMEGA_BROWSER_NETWORK_BUFFER_REQUESTS = 500;
/** Messages a console read returns when `maxMessages` is not given. */
export const OMEGA_BROWSER_CONSOLE_DEFAULT_MAX_MESSAGES = 50;
/** The most messages one console read may ask for. */
export const OMEGA_BROWSER_CONSOLE_MAX_MESSAGES = 200;
/** Requests a network read returns when `maxRequests` is not given. */
export const OMEGA_BROWSER_NETWORK_DEFAULT_MAX_REQUESTS = 100;
/** The most requests one network read may ask for. */
export const OMEGA_BROWSER_NETWORK_MAX_REQUESTS = 200;
/** The most resource type names one network read may filter by. */
export const OMEGA_BROWSER_NETWORK_MAX_RESOURCE_TYPES = 8;
const MAX_RESOURCE_TYPE_CHARS = 32;
/** The longest request URL a record keeps; a longer one is cut with the truncation marker. */
export const OMEGA_BROWSER_PAGE_LOG_URL_MAX_CHARS = 2048;
/** The most characters of records one call returns; records past it stay for the next read and the result reports `truncated`. */
export const OMEGA_BROWSER_PAGE_LOG_RESULT_MAX_CHARS = 100_000;
/** The longest console text a record keeps. */
export const OMEGA_BROWSER_PAGE_LOG_CONSOLE_MAX_CHARS = 512;

/** The console levels a read can ask for. */
export type OmegaBrowserConsoleLevel = "all" | "warning" | "error";

/** Input of `browser_console_messages`. */
export interface OmegaBrowserConsoleMessagesInput extends JsonObject {
  /** `"warning"` returns warnings and errors, `"error"` returns errors only. Defaults to `"all"`. */
  readonly level?: OmegaBrowserConsoleLevel;
  /** Return only messages with a larger sequence number than this one. */
  readonly sinceSequence?: number;
  /** Defaults to 50; from 1 to 200. */
  readonly maxMessages?: number;
}

/** Input of `browser_network_requests`. */
export interface OmegaBrowserNetworkRequestsInput extends JsonObject {
  /** Return only requests that failed or were refused. */
  readonly failedOnly?: boolean;
  /** Return only requests of these resource types (1 to 8 names such as `fetch`, `document`, `image`). */
  readonly resourceTypes?: string[];
  /** Return only requests with a larger sequence number than this one. */
  readonly sinceSequence?: number;
  /** Defaults to 100; from 1 to 200. */
  readonly maxRequests?: number;
}

/** The console input after validation and defaults. */
export type NormalizedBrowserConsoleMessagesInput = {
  readonly level: OmegaBrowserConsoleLevel;
  readonly sinceSequence: number;
  readonly maxMessages: number;
};

/** The network input after validation and defaults. */
export type NormalizedBrowserNetworkRequestsInput = {
  readonly failedOnly: boolean;
  readonly resourceTypes: readonly string[];
  readonly sinceSequence: number;
  readonly maxRequests: number;
};

/** One console message: its type and its text, collapsed, redacted by redactPageLogConsoleText and cut at 512 characters. */
export interface BrowserConsoleMessageRecord extends JsonObject {
  readonly sequence: number;
  readonly type: string;
  readonly text: string;
}

/**
 * One network request. A refused request has `refused: true`, an origin-only `url`, and no `status`, `failure` or `bytes`.
 * A request that has no response and has not finished shows its origin only.
 */
export interface BrowserNetworkRequestRecord extends JsonObject {
  readonly sequence: number;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly status?: number;
  readonly failure?: string;
  readonly refused?: true;
  readonly bytes?: number;
}

/** Result of `browser_console_messages`. */
export interface OmegaBrowserConsoleMessagesResult extends JsonObject {
  readonly protocol: typeof OMEGA_BROWSER_CONSOLE_PROTOCOL;
  readonly providerId: string;
  readonly url: string;
  readonly messages: BrowserConsoleMessageRecord[];
  readonly returned: number;
  /** Messages this tab produced that its buffer no longer holds, and events the take-over fence dropped. */
  readonly dropped: number;
  /** True when more matching messages exist than this call returned. */
  readonly truncated: boolean;
  /** Pass this as `sinceSequence` to read what comes next. */
  readonly lastSequence: number;
}

/** Result of `browser_network_requests`. */
export interface OmegaBrowserNetworkRequestsResult extends JsonObject {
  readonly protocol: typeof OMEGA_BROWSER_NETWORK_PROTOCOL;
  readonly providerId: string;
  readonly url: string;
  readonly requests: BrowserNetworkRequestRecord[];
  readonly returned: number;
  /** Requests this tab made that its buffer no longer holds, and events the take-over fence dropped. */
  readonly dropped: number;
  /** True when more matching requests exist than this call returned. */
  readonly truncated: boolean;
  /** Pass this as `sinceSequence` to read what comes next. */
  readonly lastSequence: number;
}

/** What the provider keeps of one console message. */
export interface PageConsoleEntry {
  readonly type: string;
  readonly text: string;
}

/**
 * What the provider keeps of one request. The raw URL is not kept in the entry: `url` is the origin-and-path projection and
 * `origin` the origin alone, which is all a refused or unanswered request may show. The provider judges `refusedAtRequest`.
 */
export interface PageRequestEntry {
  readonly method: string;
  readonly url: string;
  readonly origin: string;
  readonly resourceType: string;
  /** True when the provider refused the request: the origin policy's verdict, or a refusal a pause, a route or the egress proxy noted. */
  refusedAtRequest: boolean;
  /** True once the request finished or failed. Before that, and with no response, only its origin is shown. */
  settled?: boolean;
  /** The response status code. */
  httpStatus?: number;
  failure?: string;
  bytes?: number;
}

/** A bounded buffer: pushing past the capacity drops the oldest entry and counts it. */
export class PageLogRing<T> {
  private readonly entries: { readonly sequence: number; readonly value: T }[] = [];
  private nextSequence = 1;
  private droppedCount = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("A page log buffer needs a capacity of at least 1.");
  }

  push(value: T): number {
    const sequence = this.nextSequence++;
    this.entries.push({ sequence, value });
    if (this.entries.length > this.capacity) {
      this.entries.shift();
      this.droppedCount += 1;
    }
    return sequence;
  }

  get size(): number {
    return this.entries.length;
  }

  /** Entries lost to the capacity, and events the take-over fence dropped. */
  get dropped(): number {
    return this.droppedCount;
  }

  /** Counts an event that was dropped before it reached the buffer. */
  noteDropped(): void {
    this.droppedCount += 1;
  }

  /** The sequence of the newest entry pushed, or 0 when none was. */
  get lastSequence(): number {
    return this.nextSequence - 1;
  }

  /** The entries after `sinceSequence` that `accept` takes, oldest first, at most `max` of them. */
  read(
    sinceSequence: number,
    max: number,
    accept: (value: T) => boolean = () => true,
  ): { readonly entries: readonly { readonly sequence: number; readonly value: T }[]; readonly truncated: boolean } {
    const matching = this.entries.filter((entry) => entry.sequence > sinceSequence && accept(entry.value));
    return { entries: matching.slice(0, max), truncated: matching.length > max };
  }
}

/** The two buffers of one tab. */
export class PageLogs {
  readonly console = new PageLogRing<PageConsoleEntry>(OMEGA_BROWSER_CONSOLE_BUFFER_MESSAGES);
  readonly network = new PageLogRing<PageRequestEntry>(OMEGA_BROWSER_NETWORK_BUFFER_REQUESTS);
  /** The wait the last console record started (its level and when it was recorded), or `undefined` when it started none. The waits that are read are in `consoleAwaitingByLevel`. */
  consoleAwaitingValue: { readonly type: string; readonly at: number } | undefined;
  /** The waits of the console records that ended where a value is still to come, one per level: the time of the record. At most 32 levels; created when first needed. */
  consoleAwaitingByLevel?: Map<string, number>;
  /** The waits that only the run, marked or fail-closed rules start, one per level, kept apart so they never take a level's place in `consoleAwaitingByLevel`. At most 32 levels, never dropped. */
  consoleAwaitingApartByLevel?: Map<string, number>;
  /** The time of the last record that started a wait apart while all 32 levels apart were waiting: every record within the window of it is withheld, whatever its level. */
  consoleAwaitingAnyLevelSince?: number;
  /** Response size reads in flight; a read of the network log waits for them so a finished request shows its size. */
  readonly pendingSizes = new Set<Promise<void>>();
  /** Frees every pending size read; used when the page closes. */
  readonly releasers = new Set<() => void>();

  /** Frees the reads that wait for responses of a page that can no longer finish them. */
  releaseAll(): void {
    for (const release of [...this.releasers]) release();
    this.releasers.clear();
  }
}

export function normalizeBrowserConsoleMessagesInput(input: OmegaBrowserConsoleMessagesInput): NormalizedBrowserConsoleMessagesInput {
  const rawInput = input as Record<string, unknown>;
  const level = rawInput["level"];
  if (level !== undefined && level !== "all" && level !== "warning" && level !== "error") {
    throw pageLogsError('level must be "all", "warning" or "error" when provided.');
  }
  return {
    level: level ?? "all",
    sinceSequence: sinceSequenceOf(rawInput),
    maxMessages: boundedCount(rawInput["maxMessages"], "maxMessages", OMEGA_BROWSER_CONSOLE_DEFAULT_MAX_MESSAGES, OMEGA_BROWSER_CONSOLE_MAX_MESSAGES),
  };
}

export function normalizeBrowserNetworkRequestsInput(input: OmegaBrowserNetworkRequestsInput): NormalizedBrowserNetworkRequestsInput {
  const rawInput = input as Record<string, unknown>;
  const failedOnly = rawInput["failedOnly"];
  if (failedOnly !== undefined && typeof failedOnly !== "boolean") throw pageLogsError("failedOnly must be a boolean when provided.");
  const rawTypes = rawInput["resourceTypes"];
  let resourceTypes: string[] = [];
  if (rawTypes !== undefined) {
    if (!Array.isArray(rawTypes) || rawTypes.length < 1 || rawTypes.length > OMEGA_BROWSER_NETWORK_MAX_RESOURCE_TYPES) {
      throw pageLogsError(`resourceTypes must contain between 1 and ${OMEGA_BROWSER_NETWORK_MAX_RESOURCE_TYPES} names when provided.`);
    }
    resourceTypes = rawTypes.map((rawType, index) => {
      const name = typeof rawType === "string" ? rawType.trim().toLowerCase() : "";
      if (name.length === 0 || name.length > MAX_RESOURCE_TYPE_CHARS) {
        throw pageLogsError(`resourceTypes[${index}] must be a nonempty string of at most ${MAX_RESOURCE_TYPE_CHARS} characters.`);
      }
      return name;
    });
  }
  return {
    failedOnly: failedOnly ?? false,
    resourceTypes,
    sinceSequence: sinceSequenceOf(rawInput),
    maxRequests: boundedCount(rawInput["maxRequests"], "maxRequests", OMEGA_BROWSER_NETWORK_DEFAULT_MAX_REQUESTS, OMEGA_BROWSER_NETWORK_MAX_REQUESTS),
  };
}

export function buildBrowserConsoleMessagesResult(
  ring: PageLogRing<PageConsoleEntry>,
  input: NormalizedBrowserConsoleMessagesInput,
  context: { readonly providerId: string; readonly url: string; /** Applied to each message's text when it is read, so a URL the provider has since refused is shown as its origin only. */ readonly projectText?: (text: string) => string },
): OmegaBrowserConsoleMessagesResult {
  const read = ring.read(input.sinceSequence, input.maxMessages, (entry) => consoleLevelMatches(input.level, entry.type));
  const fitted = fitToCharBudget(read.entries, (entry) => JSON.stringify(entry.value).length + 24);
  const entries = fitted.entries;
  const truncated = read.truncated || fitted.cut;
  const messages = entries.map((entry): BrowserConsoleMessageRecord => ({ sequence: entry.sequence, type: entry.value.type, text: context.projectText === undefined ? entry.value.text : context.projectText(entry.value.text) }));
  return {
    protocol: OMEGA_BROWSER_CONSOLE_PROTOCOL,
    providerId: context.providerId,
    url: context.url,
    messages,
    returned: messages.length,
    dropped: ring.dropped,
    truncated,
    lastSequence: lastSequenceOf(ring, entries, truncated),
  };
}

export function buildBrowserNetworkRequestsResult(
  ring: PageLogRing<PageRequestEntry>,
  input: NormalizedBrowserNetworkRequestsInput,
  context: { readonly providerId: string; readonly url: string },
  isRefused: (entry: PageRequestEntry) => boolean,
): OmegaBrowserNetworkRequestsResult {
  const read = ring.read(input.sinceSequence, input.maxRequests, (entry) => {
    if (input.resourceTypes.length > 0 && !input.resourceTypes.includes(entry.resourceType)) return false;
    return !input.failedOnly || entry.failure !== undefined || isRefused(entry);
  });
  const fitted = fitToCharBudget(read.entries, (entry) => JSON.stringify(entry.value.url).length + 160);
  const entries = fitted.entries;
  const truncated = read.truncated || fitted.cut;
  const requests = entries.map((entry): BrowserNetworkRequestRecord => {
    const { sequence, value } = entry;
    if (isRefused(value)) {
      return { sequence, method: value.method, url: value.origin, resourceType: value.resourceType, refused: true };
    }
    // A refusal can be noted after the request event, so before the request has a response or has settled its path is not
    // known to be one the provider allowed: only its origin is shown.
    const answered = value.settled === true || value.httpStatus !== undefined;
    return {
      sequence,
      method: value.method,
      url: answered ? value.url : value.origin,
      resourceType: value.resourceType,
      ...(value.httpStatus !== undefined ? { status: value.httpStatus } : {}),
      ...(value.failure !== undefined ? { failure: value.failure } : {}),
      ...(value.bytes !== undefined ? { bytes: value.bytes } : {}),
    };
  });
  return {
    protocol: OMEGA_BROWSER_NETWORK_PROTOCOL,
    providerId: context.providerId,
    url: context.url,
    requests,
    returned: requests.length,
    dropped: ring.dropped,
    truncated,
    lastSequence: failedOnlyCap(ring, input, lastSequenceOf(ring, entries, truncated), truncated, isRefused),
  };
}

/**
 * A failed-only read must not move its cursor past a request still in flight: that request may fail later, and a
 * read from a later cursor would skip it. The cursor stops just below the oldest request of a listed resource type that
 * has neither settled nor been refused, and not below what the caller already passed. A truncated read is the
 * exception: its cursor is the last record it returned, so the next read goes on from there and every read makes
 * progress; an in-flight request before that record is not looked at again.
 */
function failedOnlyCap(
  ring: PageLogRing<PageRequestEntry>,
  input: NormalizedBrowserNetworkRequestsInput,
  lastSequence: number,
  truncated: boolean,
  isRefused: (entry: PageRequestEntry) => boolean,
): number {
  if (!input.failedOnly || truncated) return lastSequence;
  const { entries } = ring.read(
    input.sinceSequence,
    Number.MAX_SAFE_INTEGER,
    (entry) => entry.settled !== true && entry.resourceType !== "eventsource" && (input.resourceTypes.length === 0 || input.resourceTypes.includes(entry.resourceType)) && !isRefused(entry),
  );
  const oldest = entries[0];
  return oldest === undefined ? lastSequence : Math.max(input.sinceSequence, Math.min(lastSequence, oldest.sequence - 1));
}

/** The leading entries whose size fits the per-call budget; at least one is kept so each read makes progress. */
function fitToCharBudget<E>(entries: readonly E[], sizeOf: (entry: E) => number): { readonly entries: readonly E[]; readonly cut: boolean } {
  let chars = 0;
  for (let index = 0; index < entries.length; index += 1) {
    chars += sizeOf(entries[index]!);
    if (chars > OMEGA_BROWSER_PAGE_LOG_RESULT_MAX_CHARS && index > 0) return { entries: entries.slice(0, index), cut: true };
  }
  return { entries, cut: false };
}

function consoleLevelMatches(level: OmegaBrowserConsoleLevel, type: string): boolean {
  if (level === "all") return true;
  if (level === "error") return type === "error" || type === "assert";
  return type === "warning" || type === "error" || type === "assert";
}

/** The last sequence a caller has now seen: what it was given when more remain, else everything in the buffer. */
function lastSequenceOf(ring: PageLogRing<unknown>, entries: readonly { readonly sequence: number }[], truncated: boolean): number {
  const last = entries[entries.length - 1];
  return truncated && last !== undefined ? last.sequence : ring.lastSequence;
}

function sinceSequenceOf(rawInput: Record<string, unknown>): number {
  const since = rawInput["sinceSequence"];
  if (since === undefined) return 0;
  if (typeof since !== "number" || !Number.isInteger(since) || since < 0) throw pageLogsError("sinceSequence must be a non-negative integer when provided.");
  return since;
}

function boundedCount(value: unknown, field: string, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw pageLogsError(`${field} must be an integer from 1 to ${max} when provided.`);
  }
  return value;
}

function pageLogsError(message: string): Error {
  return new Error(message);
}

/** Cut at `maxChars` with the same marker the other diagnostics use. */
export function truncatePageLogText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

/** Console text past this many characters is cut before redaction runs, so a page cannot make the redactor scan megabytes. */
const REDACTION_INPUT_MAX_CHARS = 4096;

// Every pattern the redactor decides with is built once and applied through the helpers in own-fields.ts, which call the
// regular-expression methods captured when the module loaded.
const FORMAT_CHARACTERS = /\p{Cf}/gu;
/** Unicode White_Space: the characters of JavaScript's `\s` (which holds all of them but one) and U+0085 (NEL). */
const WHITESPACE_RUN = /[\s\u0085]+/gu;
const BLANK = String.raw`[\s\u0085]`;
/**
 * The Default_Ignorable_Code_Point property as ranges, copied from DerivedCoreProperties.txt of the Unicode Character
 * Database 15.1.0 (the version Node 22 ships): the soft hyphen, the combining grapheme joiner, the Arabic letter mark,
 * the Hangul and Khmer fillers, the Mongolian free variation selectors (U+180B-U+180F), the zero-width and directional
 * formatting characters, the invisible operators, the variation selectors, the Halfwidth Hangul filler and the tag
 * characters (U+E0000-U+E0FFF). They are left out of the text for matching only, so they cannot split a key.
 */
const DEFAULT_IGNORABLE_RANGES: readonly (readonly [number, number])[] = [
  [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f], [0x202a, 0x202e],
  [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfff8], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
];
const codePointEscape = (code: number): string => `\\u{${code.toString(16)}}`;
const INVISIBLE_FILLERS = new RegExp(`[${DEFAULT_IGNORABLE_RANGES.map(([first, last]) => (first === last ? codePointEscape(first) : `${codePointEscape(first)}-${codePointEscape(last)}`)).join("")}]`, "gu");
function isDefaultIgnorable(code: number): boolean {
  for (const [first, last] of DEFAULT_IGNORABLE_RANGES) {
    if (code >= first && code <= last) return true;
  }
  return false;
}
/**
 * Every escape a terminal shows as nothing, for the views that read an escape as a separator or as nothing: CSI (ESC `[`, parameter bytes
 * 0x30-0x3F, intermediate bytes 0x20-0x2F, a final byte 0x40-0x7E), the C1 form of CSI (0x9B), OSC (ESC `]`, text, then BEL, ESC `\` or the C1
 * string terminator), the string controls (DCS, SOS, PM and APC as `ESC P`, `ESC X`, `ESC ^`, `ESC _` or their C1 characters, and the C1 form of OSC, up to BEL,
 * `ESC \` or the C1 string terminator) and the charset designators and other escapes with intermediate bytes (`ESC ( B`, `ESC ) 0`,
 * `ESC # 8`). No body holds an ESC or another string introducer, so every escape is read once and the cost is linear.
 */
const TERMINAL_ESCAPE = /\x1b\[[0-?]*[ -\/]*[@-~]|\x9b[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\+|\x9c)|(?:\x1b[PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x90\x98\x9c-\x9f]*(?:\x07|\x1b\\+|\x9c)|\x1b[ -\/]+[0-~]|\x1b[0-?@-OQ-WYZ\\`-~]/gu;
/** The control characters that are not white space: C0 (ESC included), DEL and C1 but U+0085. A control inside a word is left out for matching only (`pa\x01ss`). */
const CONTROL_CHARACTER = "[\\x00-\\x08\\x0e-\\x1f\\x7f-\\x84\\x86-\\x9f]";
const ANSI_START = new RegExp(CONTROL_CHARACTER, "u");
/** A terminal escape or a lone control character: what the left-out and blank readings remove. */
const ESCAPE_OR_CONTROL = new RegExp(`${TERMINAL_ESCAPE.source}|${CONTROL_CHARACTER}`, "gu");
const HANGUL_FILLERS = /[\u115f\u1160\u3164\uffa0]/gu;
const NON_ASCII = /[^\x00-\x7f]/u;
// A scheme may follow a word character (`200https://h/p`), so no word boundary is asked for in front of it.
// A scheme may also start right after a whole CSI whatever its final byte is (`\x1b[2Khttps://h/p`, `\x1b[1Ahttps://h/p`), but not on the bytes of a CSI.
const ABSOLUTE_URL = /(?=[A-Za-z])(?:(?<![A-Za-z])(?<!\x1b\[[0-?]{0,256}[ -/]{0,16})|(?<=\x1b\[[0-?]{0,256}[ -/]{0,16}[@-~]))[A-Za-z][A-Za-z0-9+.-]*:(?:\\*\/){2}[^\s"'<>`\x1b\x07]+/gu;
const ESCAPED_SLASH = /(?<!\\)\\+\//gu;
const TRAILING_PUNCTUATION = /(?<![.,;:!?)\]}])[.,;:!?)\]}]+$/u;
/** How many times escape sequences are decoded again while the text still changes (`%2574` is `%74` and then `t`). */
const REDACTION_DECODE_LEVELS = 8;
/** The most punctuation units read between a name and its separator (`**token**:`, `(token):`, `token?:`, `"token\":`). */
const KEY_PUNCTUATION_MAX_UNITS = 8;
/** The longest run of name characters read in one piece after a credential word. A longer run is not read to its end: the value is taken to start where the bound falls. */
const KEY_NAME_MAX_CHARS = 256;
/** The longest run of backslashes, blanks or gap characters read in one piece (atomically) between a name and its value; a longer run ends there, and what follows is part of the value. */
const RUN_MAX_CHARS = 256;
/** The longest run of backslashes read in front of a quote or a separator. A longer run ends the key where it starts and the rest of the line is the value, so the punctuation one key reads is at most 24 units of 17 characters, whatever follows. */
const UNIT_BACKSLASH_MAX = 16;
const NAME_CHARS = String.raw`[A-Za-z0-9_.\[\]-]`;

// A credential key is a credential word, up to three runs of name characters (each at most 256 characters, read in one
// piece and not given back) with a few punctuation units between them (quotes in any form included), and then a
// separator: optional blanks and backslashes, `=`, `:`, `=>`, `->`, `>`, `|`, a symbol or punctuation character outside ASCII
// (`∶`, `→`), written plainly, as an entity or percent-encoded, and the blanks before the value. A blank, or a backslash before
// a blank, right after the name is a separator as well (`token x`, `token\ x`, `Authorization Token x`), so a name of several
// words ends at its first blank. Nothing in front of the word is read: whatever stands before a key, a prefix of any length
// included, is kept as it is, and the value is not parsed at all.
//
// The key is read to a value in three ways, tried in this order at one word: the separator is found within three runs and
// the punctuation between them; or a run of name characters is longer than the bound, and the value is taken to start at the
// bound; or the separator is not found at all (`token/a/b/c: x`, more than 24 punctuation units, `token/x` at the end of
// the text) and the value is taken to start after the first punctuation. Each of the last two redacts more than the value.
//
// Words that are common inside other words are read only at a word boundary or a camelCase one, and are matched by a
// second pattern that is case-sensitive: `dbPass`, `userPw`, `DB_PASS`, `DBPASS` and `otpCode` count; `passed`, `compass`,
// `design` and `inside` do not. The word must also end at a name boundary: the end of the name, `_`, `-`, `.`, a digit, or a
// lower-to-Upper camelCase step (`passWord`, `PASS_x`, `pass2`). `SIDEBAR`, `PASSPORT`, `OTPLIB` and `PWA` do not count. Where the
// boundary is uncertain the key is read (`COMPASS HEADING` and `DBPASS=x`).
/**
 * Latin and Cyrillic letters that look like each other, folded to the Latin letter for matching only. A small pinned table: the Cyrillic and
 * Greek entries of the Unicode Consortium's confusables.txt (UTS #39, Unicode 15.1.0) whose target is a lower- or upper-case ASCII letter and that
 * are in common use in text. NFKC does not fold them. The table is applied to the text and, at build time, to the credential words below, so a word
 * written in Cyrillic is matched by the same letters it is folded to.
 */
const CONFUSABLES: Readonly<Record<string, string>> = {
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ј": "j", "ѕ": "s", "һ": "h", "ԁ": "d", "ԛ": "q", "ԝ": "w", "ӏ": "l",
  // The lower-case forms of the capitals below that have none above, so a word written in capitals and one in lower case fold to the same letters.
  "в": "b", "к": "k", "м": "m", "н": "h", "т": "t",
  "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "Х": "X", "І": "I", "Ј": "J", "Ѕ": "S", "У": "Y",
  "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K", "Μ": "M", "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X",
  "α": "a", "ι": "i", "ν": "v", "ο": "o", "ρ": "p", "υ": "u",
};
const CONFUSABLE_MAP: ReadonlyMap<string, string> = new Map(Object.entries(CONFUSABLES));
const foldConfusables = (text: string): string => {
  let out = "";
  for (const letter of text) out += CONFUSABLE_MAP.get(letter) ?? letter;
  return out;
};
/**
 * Credential words of other languages, read with the same key grammar as the English ones: German `Passwort` and `Kennwort`, Spanish
 * `contraseña` and `clave`, French `mot de passe`, Portuguese `senha`, Italian `parola`, Dutch `wachtwoord`, Polish `hasło`, Russian `пароль` and
 * `токен`, Chinese `密码` and `口令`, Japanese `パスワード`, Korean `비밀번호`. The words of a name of several words may be joined by a blank, `_`, `-`, `+`
 * or `.`; `clave`, `senha`, `parola` and `hasło` are read only when no ASCII letter stands in front of them. Each word is folded like the text (Cyrillic
 * lookalikes), so `пароль` is matched as the letters it is folded to.
 */
const FOREIGN_WORD_JOINER = String.raw`(?:[ _+.-]|\\+_)?`;
const FOREIGN_BOUNDED = "(?<![A-Za-z])";
const FOREIGN_CREDENTIAL_WORDS = (() => {
  const phrase = (words: string): string => words.split(" ").map((part) => [...foldConfusables(part)].map((letter) => (letter === "ñ" ? "[nñ]" : letter)).join("")).join(FOREIGN_WORD_JOINER);
  const open = ["passwort", "kennwort", "contraseña", "mot de passe", "wachtwoord", "пароль", "токен", "密码", "口令", "パスワード", "비밀번호"];
  const bounded = ["clave", "senha", "parola", "hasło"];
  return [...open.map(phrase), ...bounded.map((word) => `${FOREIGN_BOUNDED}${phrase(word)}`)].join("|");
})();
const API_JOINER = String.raw`(?:[ _+.-]|\\+_)?`;
const CREDENTIAL_WORDS = `${FOREIGN_CREDENTIAL_WORDS}|token|secret|password|passwd|passphrase|passcode|pwd|jwt|credential|api${API_JOINER}key|access${API_JOINER}key|private${API_JOINER}key|session|sessid|cookie|signature|auth(?!or(?!i[sz]ation))|(?:otp|pin|pass|auth|verification|verify|mfa|2fa|sms|recovery|backup|reset|invite|security|login|two[_-]?factor|one[_-]?time)[ _-]?code|(?<![A-Za-z])pin(?![A-Za-z])`;
const BOUNDARY_BEFORE = "(?:(?<![A-Za-z])|(?<=\\\\[nrtbf])|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z]))";
const NAME_BOUNDARY_AFTER = "(?:(?![A-Za-z])|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z]))";
// `Key` as the end of a camelCase name (`clientKey`) or after `_` or `-` (`client_key`, `x-key`), read when what follows is not a lower-case
// letter: `clientKey_id`, `STRIPE_KEY_LIVE`, `masterKeyBase64`, `signingKeyPem` and `clientKeyId` are credential names, and so is
// `onKeyDown`, `onKey`, `handleKey` and `primary_key`, which are over-redacted; a bare `key`
// and `Key` inside a name (`myKeyboard`) are not credential words.
const ci = (word: string): string => [...word].map((letter) => (/[a-z]/iu.test(letter) ? `[${letter.toLowerCase()}${letter.toUpperCase()}]` : letter)).join("");
// A word that is read whatever stands in front of it, as long as it ends the name (the end is a name boundary). A word in capitals
// (`AWSKEY`, `USERSID`, `clientKEY`, `DBPASS`) or that carries a capital (`clientKey`) is read as it stands. A word in lower case behind
// a prefix (`usersid=x`, `masterkey: x`, `dbpass,x`, `dbpass x`) is read like any other name: a separator or a blank after it ends the key, so
// prose such as `the monkey sat`, `hotkey fired`, `compass north` and `bypass the` is over-redacted from the blank on.
const NAME_PREFIX = "(?<=[A-Za-z0-9])";
const GLUED_WORDS = ["key", "sid", "sig", "pass", "pw", "otp"].map(ci).join("|");
const GLUED_UPPER_WORDS = "KEY|SID|SIG|PASS|PW|OTP";
// A short word with a suffix that names a secret (`pwhash`, `passhash`, `otpseed`, `OTPcode`, `SIDvalue`, `SIGvalue`).
const SHORT_WORD_SUFFIXES = ["hash", "seed", "code", "value", "salt", "digest", "key", "phrase"].map(ci).join("|");
const SHORT_WORD_WITH_SUFFIX = `(?:${["pass", "pw", "otp", "sid", "sig"].map(ci).join("|")})(?:${SHORT_WORD_SUFFIXES})`;
// A name word directly before `key` (`License key`, `licenseKey`, `Signing key`, `client_key`): license, client, signing, session, access, refresh, private, api, auth, secret, master.
// The blank, `_`, `+` and `-` may stand between; `.` may not (`client.key` is a path).
const KEY_NAME_WORDS = ["license", "client", "signing", "session", "access", "refresh", "private", "api", "auth", "secret", "master"].map(ci).join("|");
const TWO_WORD_KEY = `(?:${KEY_NAME_WORDS})(?:[ _+-]|\\\\+_|\\\\+[nrt])?${ci("key")}(?![a-z])`;
const CREDENTIAL_SHORT_WORDS = `(?:${BOUNDARY_BEFORE}(?:[Pp]ass|PASS|[Pp]w|PW|[Oo]tp|OTP|[Ss]id|SID|[Ss]ig|SIG)${NAME_BOUNDARY_AFTER}|(?<=[A-Z])(?:PASS|PW|OTP)${NAME_BOUNDARY_AFTER}|(?<=[A-Za-z0-9])Key(?![a-z])|(?<=[A-Za-z0-9](?:[_-]|\\\\+_))(?:[Kk]ey|KEY)(?![a-z])|${NAME_PREFIX}(?:${GLUED_UPPER_WORDS})${NAME_BOUNDARY_AFTER}|${NAME_PREFIX}KEY(?![a-z])(?!BOARD)|${NAME_PREFIX}(?:${GLUED_WORDS})${NAME_BOUNDARY_AFTER}|${SHORT_WORD_WITH_SUFFIX}${NAME_BOUNDARY_AFTER}|${TWO_WORD_KEY})`;
const KEY_SEPARATOR = String.raw`(?:=>|=&gt;|->|-&gt;|>|[:=,;&(+|]|&#0*(?:58|61|62);?|&#x0*3[ade];?|&colon;|&equals;|(?:%25){0,3}%3[aAdDeE]|[^\x00-\x7f\p{L}\p{N}\p{M}\s\u0085])`;

/**
 * The pattern for a credential key that starts with one of `words`. Every run of name characters, every run of backslashes
 * and every gap is read once in an atomic group (`(?=(?<run>…))\k<run>`), so none is read again when a later part fails, and a word
 * costs at most the bound of 256 characters per run, whatever follows it.
 */
function credentialKeyPattern(words: string, flags: string): RegExp {
  let group = 0;
  const atomic = (body: string): string => {
    group += 1;
    return `(?=(?<run${group}>${body}))\\k<run${group}>`;
  };
  const name = (): string => atomic(`${NAME_CHARS}{0,${KEY_NAME_MAX_CHARS}}`);
  // One punctuation unit: a run of backslashes with the quote after it, a quote, a quote as an entity or percent-encoded,
  // `%`, or any other character that is not a blank, a name character or a separator.
  const unit = (): string => `(?:${atomic(String.raw`\\{1,${UNIT_BACKSLASH_MAX}}`)}(?!\\\\)(?:["'\x60]|(?!["'\x60]))|["'\x60]|&quot;|&apos;|&#0*3[49];?|&#x0*2[27];?|%2[27]|%5[dD]|%|[^\\s\\u0085A-Za-z0-9=:\\\\"'\x60&%])`;
  const punctuation = (): string => `(?:${unit()}){0,${KEY_PUNCTUATION_MAX_UNITS}}?`;
  const gap = (): string => atomic(String.raw`(?:[\s\u0085]|\\[nrtbf]|\\){0,${RUN_MAX_CHARS}}`);
  const blanks = (): string => atomic(`${BLANK}{0,${RUN_MAX_CHARS}}`);
  // After a separator only blanks are skipped, so a value that starts with a backslash and `r`, `n` or `t` keeps no character.
  // A blank is a separator by itself, and so is a backslash run before a blank or an escaped line break (`token\ x`, `token\nx`); the
  // value starts after that one blank and the blanks that follow it.
  const end = (): string => `(?:${gap()}${KEY_SEPARATOR}${blanks()}|(?:${BLANK}|${atomic(String.raw`\\{1,${RUN_MAX_CHARS}}`)}(?:[nrt]|(?=${BLANK})))${blanks()})`;
  // A name run that reaches the bound, or a run of backslashes longer than the bound, ends the key where it stands: the value is taken to start there,
  // so what follows is redacted whatever it is, and a long run is not cut into pieces that are each tried as a unit.
  const bound = `(?:(?=${NAME_CHARS})|(?=\\\\{${UNIT_BACKSLASH_MAX + 1}}))`;
  // The separator is tried before each further run, and the punctuation is read lazily, so the first separator after the word ends the key.
  // A run that reaches the bound ends the key there: the separator after it is not looked for.
  const third = `${name()}(?:${bound}|${punctuation()}${end()})`;
  const second = `${name()}(?:${bound}|${punctuation()}(?:${end()}|${third}))`;
  const first = `${name()}(?:${bound}|${punctuation()}(?:${end()}|${second}))`;
  const unread = `${name()}(?:${unit()}){1,${KEY_PUNCTUATION_MAX_UNITS}}(?=[\\s\\S])`;
  return new RegExp(`(?:${words})(?:${first}|${unread})`, flags);
}

const CREDENTIAL_KEY = credentialKeyPattern(CREDENTIAL_WORDS, "giu");
const CREDENTIAL_KEY_SHORT = credentialKeyPattern(CREDENTIAL_SHORT_WORDS, "gu");
/**
 * The OAuth and OIDC parameters whose names are not credential words, in a URL query or fragment: `code` and `state` right after `?` or `#`, or after
 * `&` or `;` when a `?` or `#` stands before in the same unbroken run (`GET /cb?state=s1&code=c2`, `#access_token=x&state=q`). The value starts after
 * the `=` and the blanks that follow it. A bare `code=5` or `state=ready` outside a URL is not read. `id_token`, `access_token`, `refresh_token`
 * and the other names with a credential word are read by the key patterns.
 */
const URL_PARAMETER = /(?:code|state)=[\s\u0085]{0,256}/giu;
/**
 * A dotted name that ends in `key` (`client.key: x`, `ssl.key=x`, `config.client.key => x`): the word after a name character and a dot, a separator
 * (`=`, `:` or `=>`) and the blanks after it. The word ends the name (`client.keyboard` is not read), and no separator means no value: `client.key from disk`
 * and a bare path (`/etc/ssl/client.key`) stay. Names that end in token, secret or password are read by the key patterns.
 * One owner is exempt: when the segment right before `.key` is exactly `e`, `ev`, `evt`, `event`, `item`, `row`, `node`, `entry` or `record`, in lower case and as a
 * whole segment (after the start of the record or a character that is not a name character), and the `key` is in lower case, the name is a keyboard or row field
 * (`e.key: Enter`, `item.key: name`) and the value is left to `BARE_KEY`, which still redacts a value that looks like a credential. An owner outside that list
 * (`server`, `app-1`, `client`) and a `.KEY` in capitals stay redacted. The pattern has no `i` flag: the exemption reads lower case only, so `key` is spelled out, and a `.KEY` of any owner is the second branch.
 */
const DOTTED_KEY = new RegExp(String.raw`(?<=[A-Za-z0-9_-]\.)(?:(?<!(?:^|[^A-Za-z0-9_-])(?:e|ev|evt|event|item|row|node|entry|record)\.)[kK][eE][yY]|KEY)(?![A-Za-z0-9])[\\"'\x60]{0,16}[\s\u0085]{0,256}(?:=>|[:=])[\s\u0085]{0,256}`, "gu");
/**
 * `key` or `refresh` as a bare name (not the end of a longer one), its separator (`=` or `:`), and the quotes and blanks after it. What follows is read as a
 * value by `looksLikeCredential`.
 */
const BARE_KEY = /(?<![A-Za-z0-9])(?:key|refresh)[\\"'`]{0,16}[\s\u0085]{0,16}[:=][\s\u0085]{0,16}[\\"'`]{0,16}/giu;
/** The characters of a value that follows a bare key: up to the first blank, quote or backslash (a comma, a semicolon or a bracket inside the value does not end it). */
const BARE_VALUE = /[^\s\u0085\\"'`]{0,257}/gu;
/** The shortest value that reads as a credential by its characters, and the most characters of one that are looked at. */
const BARE_VALUE_MIN_CHARS = 16;
const BARE_VALUE_MAX_CHARS = 256;
/** The shortest value that reads as a credential when it holds a letter and a digit, whatever else it holds: a hex or base32 key has two kinds only. */
const BARE_VALUE_LETTER_DIGIT_MIN_CHARS = 20;
/** The prefixes of well-known credentials: `sk-`, `ghp_`, `xox`, `AKIA` and `eyJ` (the start of a JWT), followed by at least one more character. */
const KNOWN_TOKEN_PREFIXES: readonly string[] = ["sk-", "ghp_", "xox", "AKIA", "eyJ"];

/** `Bearer` or `Basic` and the blanks after it, wherever the word stands (after a JSON-escaped line break too). The blanks may be `%20` or an escaped `\n`, `\r` or `\t`, in any order. The value starts after one separator and the blanks that follow it. This is the round 10 rule: it is always scanned (see CREDENTIAL_SCHEME_RUN), so no input is withheld less than it was. */
const CREDENTIAL_SCHEME_BASE = /(?:(?<![A-Za-z0-9])|(?<=\\[nrtbf]))(?:bearer|basic)(?:[:=]|[\s\u0085]|%20|\\[nrt])(?:[:=]|[\s\u0085]|%20|\\[nrt])*/giu;
/**
 * The same rule with a run of any number of backslashes before `n`, `r` or `t` read as one blank (stringification doubles them). A rule of its own, scanned
 * in addition to CREDENTIAL_SCHEME_BASE and never in place of it: the cut is the earliest of the two, so a reading that lets the escape readings of `readings`
 * run past a backslash run (a control character between the word and the blank, then an OSC) cannot move the cut later than round 10 put it.
 */
const CREDENTIAL_SCHEME_RUN = /(?:(?<![A-Za-z0-9])|(?<=\\[nrtbf]))(?:bearer|basic)(?:[:=]|[\s\u0085]|%20|\\+[nrt])(?:[:=]|[\s\u0085]|%20|\\+[nrt])*/giu;
/** A character written as an escape sequence: `\u0074`, `\x74` (the backslash may be doubled by stringification), `%74`, `%EF%BD%94` (UTF-8), `&#116;` or `&#x74;`, a named entity, or the JSON escapes `\b` and `\f`. */
const NAMED_ENTITIES: Readonly<Record<string, number>> = {
  amp: 38, quot: 34, apos: 39, colon: 58, equals: 61, nbsp: 32, lt: 60, gt: 62, lpar: 40, rpar: 41, num: 35, lsqb: 91, rsqb: 93, shy: 0xad, zwj: 0x200d, zwnj: 0x200c, zerowidthspace: 0x200b, period: 46, plus: 43, underbar: 95, newline: 10, tab: 9, lrm: 0x200e, rlm: 0x200f,
  nobreak: 0x2060, applyfunction: 0x2061, af: 0x2061, invisibletimes: 0x2062, it: 0x2062, invisiblecomma: 0x2063, ic: 0x2063, lowbar: 95, hyphen: 45, bsol: 92,
  // The named entities that stand for a default-ignorable or white-space code point, from the HTML named character reference table.
  negativeverythinspace: 0x200b, negativethinspace: 0x200b, negativemediumspace: 0x200b, negativethickspace: 0x200b, nonbreakingspace: 0xa0, ensp: 0x2002, emsp: 0x2003, emsp13: 0x2004, emsp14: 0x2005, numsp: 0x2007, puncsp: 0x2008,
  thinspace: 0x2009, verythinspace: 0x200a, hairsp: 0x200a, mediumspace: 0x205f, thickspace: 0x205f,
  // Round 9: checked against the whole table. Source: the WHATWG HTML Living Standard named character references (entities.json,
  // as shipped in the `html.entities.html5` table of Python 3.12). Every entry whose value is a white-space or a Default_Ignorable
  // code point is listed here: ensp, emsp, emsp13, emsp14, numsp, puncsp, thinsp, ThinSpace, hairsp, VeryThinSpace, the five
  // NegativeXSpace names and ZeroWidthSpace, zwnj, zwj, lrm, rlm, MediumSpace, ThickSpace, NoBreak, af, ApplyFunction,
  // InvisibleTimes, it, ic, InvisibleComma, Tab, NewLine, nbsp, NonBreakingSpace and shy. The ASCII punctuation entries that a
  // separator or a name can be written with follow, so a key or its separator written as an entity is read.
  thinsp: 0x2009, comma: 44, semi: 59, excl: 33, quest: 63, lcub: 123, rcub: 125, lbrace: 123, rbrace: 125, lbrack: 91, rbrack: 93, percnt: 37, dollar: 36, commat: 64,
  ast: 42, midast: 42, sol: 47, grave: 96, hat: 94, verbar: 124, vert: 124, verticalline: 124,
};
const ESCAPE_SEQUENCE = new RegExp(
  String.raw`(?:(?<!\\)\\+|%)u(?:([0-9a-f]{4})|\{0*([0-9a-f]{1,6})\})|(?<!\\)\\+x\{0*([0-9a-f]{1,6})\}|(?<!\\)\\+x([0-9a-f]{2})|((?:%[c-d][0-9a-f]|%e[0-9a-f]|%f[0-7])(?:%[89ab][0-9a-f]){1,3})|%([0-9a-f]{2})|&#0*(\d{1,7});?|&#x0*([0-9a-f]{1,6});?|&(${Object.keys(NAMED_ENTITIES).join("|")});|(?<!\\)\\+([bf])|(?<!\\)\\+(0?[0-3][0-7]{2})(?![0-7])`,
  "giu",
);

/**
 * The console text a record keeps. Format characters (zero-width ones, the soft hyphen) are dropped and whitespace is
 * collapsed. Then the text is searched for a credential, before any URL is cut:
 * - a key whose name carries token, secret, password, passwd, passphrase, passcode, pwd, jwt, credential, api key, access
 *   key, private key (the words of a two-word name may be joined by `_`, `-`, `.`, `+`, `\_` or a blank), session, sessid,
 *   cookie, signature or auth but not author (a prefix of any length, a suffix, camelCase and a quoted key are allowed, and
 *   so are `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie`); or the word pass, pw, otp, sid or sig at a
 *   word or camelCase boundary that also ends at a name boundary (`dbPass`, `userPw`, `otpCode`, `pass2`, `PASS_word`,
 *   `connect.sid`; not `SIDEBAR`, `PASSPORT`, `OTPLIB`, `PWA`, `passed`, `compass` or `design`); or one of key, sid, sig, pass, pw
 *   and otp glued to a prefix as the end of the name, in capitals or with a capital (`AWSKEY`, `USERSID`, `clientKEY`, `DBPASS`,
 *   `hmacKEY`), and in lower case at the end of a name followed by any separator of the key grammar or a blank (`usersid=x`, `masterkey: x`, `dbpass,x`, `awskey(x)`, `dbpass x`; prose such as `the monkey sat`,
 *   `hotkey fired` or `compass north`); or a short word with a suffix (`pwhash`, `passhash`, `otpseed`, `SIDvalue`); or
 *   otp, pin, pass, verification, mfa or 2fa followed by `code`, with `_` or `-` allowed between (`otpcode`, `pinCode`, `pin_code`,
 *   `passcode`, `verificationCode`, `mfa_code`, `2faCode`; also sms, recovery, backup, reset, invite, security, login, two-factor and one-time
 *   before `code`, with a blank allowed between, and a bare `pin` word); or a name ending in `Key`, `_key` or `-key`, whatever follows it unless
 *   a lower-case letter (`clientKey`, `client_key`, `clientKey_id`, `STRIPE_KEY_LIVE`, `masterKeyBase64`, `signingKeyPem`; `onKeyDown`,
 *   `handleKeyPress` and `primary_key_id` are read as well, which over-redacts them; not `myKeyboard`);
 *   or two words, a name word and `key`: license, client, signing, session, access, refresh, private, api, auth, secret or master,
 *   joined by a blank, `_`, `+` or `-` or by nothing (`License key: x`, `licenseKey=x`, `Signing key = x`; a word after `key` does not
 *   matter, a letter after it does: `the key point is` and `client.keyboard` stay). A name word before token or secret needs
 *   no rule of its own (`Session token: x`, `client secret: x`). A bare `key` or `code` is not a credential word, except as the next two items say;
 * - a dotted name that ends in `key`, after a name character and a dot, followed by `=`, `:` or `=>` and a value (`client.key: x`, `ssl.key=x`,
 *   `config.client.key => x`): the value is replaced. The word ends the name (`client.keyboard` stays) and a separator is needed (`loaded client.key
 *   from disk` and `/etc/ssl/client.key` stay). When the segment before `.key` is exactly `e`, `ev`, `evt`, `event`, `item`, `row`, `node`, `entry` or `record` (lower case,
 *   a whole segment) the name is a keyboard or row field and stays (`e.key: Enter`, `item.key: name`), except that a value that looks like a credential is read by
 *   the next item; `.KEY` in capitals and every other owner are redacted. A dotted name that ends in token, secret or password is read by the first item;
 * - a bare `key` or `refresh` (not the end of a longer name) followed by `=` or `:` and a value that looks like a credential: a known prefix (`sk-`,
 *   `ghp_`, `xox`, `AKIA`, `eyJ`) and one more character, or at least 16 characters of which at least 3 of the 4 kinds (upper case, lower case, digit,
 *   anything else) occur, or at least 20 characters that hold both a letter and a digit (a hex or base32 key). The value is read up to the first blank, quote, backslash, `&`, `,`, `;`, `)`, `]`, `}`, `<` or `>`, at most 256 characters of it.
 *   A plain word, a value of letters alone or digits alone, or a short value stays (`key=enter`, `refresh=true`, `key=ArrowDown`, `refresh=30000`);
 * - in a URL query or fragment, the parameters `code` and `state` (`?code=x&state=y`, `GET /cb?state=s1&code=c2 200`,
 *   `#access_token=x&state=q`): the name stands right after `?` or `#`, or after `&` or `;` when a `?` or `#` stands before it in
 *   the same unbroken run. `id_token`, `access_token` and `refresh_token` hold the word token. `use code=5 to retry` and
 *   `state=ready` are not in a URL and stay;
 * - after the word, up to three runs of name characters (letters, digits, `_`, `.`, `-`, brackets; each run is read up to
 *   256 characters, and a run that is longer ends the key at the 256th character), each followed by up to 8 punctuation
 *   characters or quote marks in any form (`(token):`, `token(x):`, `**token**:`, `token?:`, `token\/x:`, `token%:`,
 *   `<token>`), then the first one of `=`, `:`, `=>`, `->`, `>` (the element form `<password>value</password>`), `,`, `;`,
 *   `&`, `(`, `+`, `|` or a symbol or punctuation character outside ASCII (`∶`, `→`), with blanks and a backslash allowed
 *   before it (`token\=x`), or else a blank, or a backslash and a blank: a credential word followed by a blank and more text
 *   counts (`console.log("token", t)` is `token t`, `Authorization Token x`, `x-api-key x`, `password is x`, `token\ x`,
 *   `Generated password for user bob: x`). When no separator is found within that grammar (`token/a/b/c: x`, more than 24
 *   punctuation characters, `token/x` at the end of the text), the value is taken to start after the first punctuation
 *   character. Over-redaction of prose such as `token expired` or `tokens/sec` is accepted;
 * - the word `Bearer` or `Basic` followed by blanks or `:` or `=`.
 * Text is read as a terminal shows it: a terminal escape (CSI, OSC, the C1 form of CSI, the string controls DCS, SOS, PM and APC, and
 * the charset designators such as `ESC ( B` and `ESC ) 0`) is read three ways in every decoded view: as it stands, left out (so
 * `pa\x1b[1mss: x` is `pass: x`) and as one blank (so `ok\x1b[0msid=x`, `token\x1b[0mx tail` and `\x1b(Bpw=x` are keys with
 * a value, and `x \x1b[1mpw=A; token=B` redacts both values); the escape stays in the kept text and goes only when it stands inside
 * a replaced span. A URL right after any CSI, whatever its final byte (`\x1b[2Khttps://h/p?x=1`), is cut like any other. The characters of the Default_Ignorable_Code_Point property
 * (Unicode 15.1.0: the variation selectors U+180B-U+180F and U+FE00-U+FE0F, the tag characters U+E0000-U+E0FFF and the
 * rest) are left out for matching, as are the named entities that stand for them (`&NegativeMediumSpace;`); a named entity for a
 * white-space character (`&ensp;`, `&thinsp;`) is a blank (the entries of the WHATWG HTML named character reference table, entities.json,
 * as shipped in Python 3.12's html.entities.html5, whose value is white space or a Default_Ignorable code point), and a blank is any Unicode White_Space character (U+0085, U+2028, U+00A0, U+3000 and the rest).
 * From the first character after the first such key and its separator (or after the scheme word), the rest of the line is
 * replaced with `[REDACTED]`; only the text before it, the key and the separator are kept. After a blank separator the value
 * starts at the first character after the blanks, so a value that starts with `\r`, `\n` or `\t` keeps none of it. The value
 * is not read, so no quote, escape, entity, bracket, comma or space inside it ends the replacement, and a second credential
 * after the first is gone with it. The text of a record is one line: a line break is collapsed to a space, and a JSON-escaped
 * `\n` inside a stringified record does not end the line, so the replacement runs to the end of the record. Text on the same
 * line as a credential key is hidden even when it is not part of the value. A key in a URL query or fragment (`?token=`,
 * `#access_token=`) is a key like any other, found before the URL is cut, so its value goes even when it is quoted, follows
 * a blank or sits outside the URL. A credential word in the host or the path of a URL (`https://api.example.com/v1/tokens`,
 * `https://h/api/session/list 200`) is read as well: the rest of the line after it is replaced.
 * The four Hangul fillers (U+115F, U+1160, U+3164, U+FFA0) are read twice, as left out (`passㅤword=x` is `password=x`) and as a blank
 * (`tokenㅤx` is `token x`); a credential found in either reading redacts.
 * The key is also looked for in the text with its escape sequences (`\u0074`, `\x74`, `%74`, `&#116;`, `%EF%BD%94`, a named
 * entity, a non-ASCII character written as an escape, the control characters `\u001b`, `\u0000`, `\u0007`, `\b` and `\f`)
 * decoded up to 8 levels, with the characters folded to NFKC (fullwidth letters, and the dotted capital `İ` as `I`) and
 * format characters left out. A key found only there is mapped back to the kept text, and the replacement starts at the
 * character that decoded to the first character of its value. The kept text is otherwise as written: no backslash is
 * removed and no entity is turned into a quote. Every absolute URL in what is kept is cut to its origin and path, so a
 * query or fragment the browser put into a message is gone. The result is cut at 512 characters. Cost is linear: in the key patterns every
 * run of name characters, backslashes or blanks is read once, at most 256 characters per run, and at most 16 backslashes in front of a quote
 * or a separator (a longer run of backslashes ends the key where it starts, so one key reads at most 24 punctuation units of 17 characters), and the walk over the matches of one rule stops after 16 matches in a row that start no earlier
 * value. The run of backslashes before `n`, `r` or `t` that the scheme rule reads after `Bearer` or `Basic` (CREDENTIAL_SCHEME_RUN) is not bounded in length: it is read
 * from the scheme word that stands right before it only, so its cost is linear in the run, and the input is at most 4096 characters. At the end of a record a run of more than 16
 * such backslashes is not counted to its end: it fails closed (the record awaits a value) when a scheme word or a key pattern stands in front of it. Each decoded level (the text as written, then up to 8 decodings) is read in 1 view when it holds no terminal escape and no
 * filler, 3 when it holds an escape (as it stands, left out, blank), 2 when it holds a filler (left out, blank) and 6 when it holds both; so a
 * record is read in at most 54 views and, with neither, in 1 view per level.
 * The marked reading: a text that holds a string control (OSC, DCS, SOS, PM or APC, with its payload up to the terminator) is read once more, with the sequence as a blank and a mark, in each reading that
 * has an escape (so at most 72 views). A scheme word or a key pattern that ends at the sequence, with any C0 control character and any blank between, has a value that starts at the mark, so the
 * replacement starts where the sequence starts and the payload is not in the kept text, with a backslash or without one. The mark is a character that no rule reads as a name, a blank or a separator. The
 * marked reading is read in addition to the blank reading and the cut is the earliest of all the readings, so no input is withheld less than before.
 * Four more readings close earlier limits. An octal escape of 3 digits, or 4 with a leading zero (`\160`, `\0160`), is decoded with the other escapes. A control
 * character (C0, DEL or C1, white space excepted) inside a word is left out for matching, in the same readings as a terminal escape (`pa\x01ss=x`, `tok\u0007en=x`).
 * Cyrillic and Greek letters that look like Latin ones are folded to the Latin letter for matching, from a pinned table (the Cyrillic and Greek entries of the
 * Unicode Consortium's confusables.txt, UTS #39, that map to an ASCII letter: `а е о р с у х і ј ѕ һ ԁ ԛ ԝ ӏ`, the capitals `А В Е К М Н О Р С Т Х І Ј Ѕ У`, the Greek
 * `Α Β Ε Ζ Η Ι Κ Μ Ν Ο Ρ Τ Υ Χ α ι ν ο ρ υ`, and the lower-case `в к м н т`), so `tоken=x` is read as `token=x`. And these credential words of other languages are read with the
 * same key grammar: `Passwort`, `Kennwort`, `contraseña`, `clave`, `mot de passe`, `senha`, `parola`, `wachtwoord`, `hasło`, `пароль`, `токен`, `密码`, `口令`, `パスワード`,
 * `비밀번호` (the words of a name of several words may be joined by a blank, `_`, `-`, `+` or `.`; `clave`, `senha`, `parola` and `hasło` are read only when no ASCII letter stands in front of them).
 * Prose that holds one of them followed by a blank (`la parola data`) is redacted from the blank on.
 * An escape sequence that is still there after the 8th decoding cannot be read, so the record is cut at its first character: from there on it is `[REDACTED]`.
 * `redactPageLogConsoleRecord` also says whether the record ends where a value is still to come (`awaitsValue`): a credential name and its separator at the end
 * with no value (`password:`), a credential and a separator at the end (`Your token is:`, `"Password (hidden):"`; closing quotes and brackets after the separator, and a
 * separator outside ASCII such as `：` or `∶`, count), or the word `Bearer` at the end in a header-like place (at the start of the record, after `:`, `=`, a quote, `Authorization` or
 * an escaped line break; or after a credential or header word (`authorization`, `token`, `password`, `header`, ...) anywhere before it (the whole record as written, and the last 4096 characters decoded): `Authorization => Bearer`, `authorization header Bearer`; `the flag bearer` does not count),
 * with blanks, escaped `\n`, `\r`, `\t` and `%20` allowed after it (more than 16 such escapes after the word and the record awaits a value as it stands). The ends are read for a record longer than the redaction input as well:
 * its last 512 characters are scanned too. The value may be logged as the next record, so
 * `recordPageConsoleMessage` keeps the next record of the same page and the same level, when it comes within 1 second of that record, as `[REDACTED]`, whatever
 * it says. The wait is kept per level (at most 32 levels): a record clears only the wait of its own level, so a record of another level is read like any other
 * and the wait of the first level goes on, and a record after the window is read like any other. The 32 levels are dropped oldest first only by the waits of the plain rules
 * (a backslash before `n`, `r` or `t` read one at a time, no marked reading, a long run at the end read as closers); every other wait is kept apart, at most 32 levels and never
 * dropped, so it never ends the wait of another level: when all 32 levels apart wait, a record that starts another one withholds each record within the window of it, whatever its level. A withheld record that ends the same
 * way restarts the wait of its own level. This function reads one record, so it keeps the text of the next one as it stands.
 * The console records of the native evidence diagnostics are read through this function as well, with a wait state of their own that follows the same rule, so a value it cuts or withholds is not in the evidence. A `Bearer` at the end of a record
 * is looked for after the lookalike letters are folded.
 * Over-redaction is accepted: prose such as `client.key: name`, a dotted key that is not a credential, or the record that follows `Your token is:` is cut.
 */
export function redactPageLogConsoleText(value: string): string {
  return redactPageLogConsoleRecord(value).text;
}

/** What the redactor makes of one console record: its text, and whether the record ends where a value is still to come. */
export interface PageLogConsoleRedaction {
  readonly text: string;
  /**
   * True when the record ends with a credential name and its separator and no value after it (`password:`), holds a credential and ends with a
   * separator (`Your token is:`), or ends with the word `Bearer` in a header-like place (`Authorization: Bearer`): the value may be logged in the next record.
   */
  readonly awaitsValue: boolean;
}

/** A character that `KEY_SEPARATOR` accepts outside ASCII: a symbol or punctuation character (`∶`, `→`). */
const NON_ASCII_SEPARATOR = /[^\x00-\x7f\p{L}\p{N}\p{M}\s\u0085]$/u;
/** The most closers (quotes, brackets, blanks) skipped from the end of a record before its separator is looked for. */
const SEPARATOR_CLOSER_MAX = 32;
/**
 * True when the record ends with `=`, `:`, `=>`, `->` or a separator outside ASCII (`：`, `∶`, `→`), with closing quotes, brackets and blanks allowed after it
 * (`"Password (hidden):"`, `Password (hidden): )`). Only the last 8 characters before the closers are read, folded to NFKC, so a fullwidth colon counts.
 */
function endsWithSeparator(text: string): boolean {
  let end = text.length;
  while (end > 0 && text.length - end < SEPARATOR_CLOSER_MAX && isBearerCloser(text[end - 1]!)) end -= 1;
  const tail = text.slice(Math.max(0, end - 8), end).normalize("NFKC");
  const last = tail[tail.length - 1];
  return last === ":" || last === "=" || tail.endsWith("=>") || tail.endsWith("->") || (last !== undefined && regExpExec(NON_ASCII_SEPARATOR, tail) !== null);
}
/**
 * The word `Bearer`, in any case, at the end of a record in a header-like place: at the start of the record, right after `:`, `=` or a quote (blanks allowed between),
 * right after the word `Authorization` (so `Proxy-Authorization` too) or right after an escaped line break. The text before it is read as far as the 32-character tail only.
 * `He was the flag bearer` has no such place. `\u0001` in front of a tail that does not begin the record keeps `^` from matching in the middle of one.
 */
const ENDS_WITH_BEARER = /(?:^|[:="'\x60]|authorization|\\[nrt])(?:\s|%20)*bearer$/iu;
/** One character of the run after the word `Bearer` that the end of a record may hold. */
function isBearerCloser(character: string): boolean {
  return "\\\"'`})]\u0085".includes(character) || character.trim() === "";
}
/** The word `Bearer` at the end of the tail, not the end of a longer word (a `%20` in front of it is a blank). */
const BEARER_WORD_END = /(?:(?<![A-Za-z0-9_])|(?<=%20))bearer$/iu;
/**
 * A credential or header word before a trailing `Bearer`: every credential word of the key patterns (`authorization`, `authentication`, `auth`, `token`, `secret`, `password`, `cookie`, `api key`, `jwt`, ...;
 * `author` and `authority` are not one) and `header`, `curl` and `basic`. `Proxy-Authorization` and `authorization%3A` hold one.
 */
const AUTHORIZATION_CONTEXT = new RegExp(`${CREDENTIAL_WORDS}|header|curl|basic|scheme`, "iu");
/**
 * The words in front of a long backslash run at the end of a record that make it fail closed: a scheme word, a word of the authorization context (every credential word of
 * the key patterns), and `key` or `refresh` anywhere (the names of the bare key rule, read wherever they stand, so `monkey` counts too: that only awaits more).
 */
const FAIL_CLOSED_CONTEXT = new RegExp(`${CREDENTIAL_WORDS}|header|curl|basic|bearer|scheme|key|refresh`, "iu");
/** The short credential words of the key patterns (`pass`, `pw`, `KEY` at a name boundary), read with their own case rules. */
const FAIL_CLOSED_SHORT_CONTEXT = new RegExp(CREDENTIAL_SHORT_WORDS, "u");
/** The control characters (C0, DEL, C1, white space excepted) that are left out for matching, as in the key patterns. */
const CONTEXT_CONTROL_CHARACTERS = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/gu;
/** How many characters before the word `Bearer` are read in their decoded forms for an authorization context; the whole text before it is read as written. */
const BEARER_CONTEXT_DECODE_CHARS = REDACTION_INPUT_MAX_CHARS;
/** The most escaped line breaks and `%20` units skipped after the word `Bearer`. */
const BEARER_ESCAPE_UNITS_MAX = 16;

/**
 * True when the record ends with the word `Bearer` in a header-like place (see `ENDS_WITH_BEARER`). Letters that look like the Latin ones (Cyrillic, Greek, fullwidth) are folded as the matcher folds them, from the
 * same pinned table, so `Bеarer` with a Cyrillic `е` counts. Only the end of the record is looked at, and the regular expression runs only when that end holds the word.
 * A run of more than 16 backslashes before `n`, `r` or `t` after the word fails closed (the record awaits a value) when a scheme word or a key pattern stands in the 4096 characters in front of the run.
 */
function endsWithBearer(text: string, read = readBearerEnd(text)): boolean {
  if (read.plain) return true;
  if (read.longRunBefore !== undefined && hasFailClosedContext(text.slice(0, read.longRunBefore))) return true;
  return false;
}

/**
 * The end of a record read for a trailing `Bearer`. `plain` is the reading of `endsWithBearer` with a long backslash run read as the escaped letter and backslashes
 * before it (the last backslash and the letter are one unit, the backslashes in front of it closers), and `longRunBefore` is where the text in front of the first
 * run of more than 16 backslashes before `n`, `r` or `t` ends, when there is one.
 */
function readBearerEnd(text: string): { readonly plain: boolean; readonly longRunBefore: number | undefined } {
  // The quotes, brackets, blanks, escaped `\n`, `\r`, `\t` and `%20` after the word are skipped from the end first, so a run of them does not push the word out of the tail that is read.
  // The escapes are counted: at most 16 of them are skipped, so the cost stays the same for any record.
  let end = text.length;
  let units = 0;
  let longRunBefore: number | undefined;
  // A run of backslashes before `n`, `r` or `t` is one blank, whatever its length (`\n`, `\\n`, `\\\n`): stringification doubles backslashes, and over-reading only awaits more.
  const escapeRunBefore = (at: number): number => {
    if (at < 2 || !"nrt".includes(text[at - 1]!) || text[at - 2] !== "\\") return 0;
    let run = 0;
    while (run <= BEARER_ESCAPE_UNITS_MAX && at - 2 - run >= 0 && text[at - 2 - run] === "\\") run += 1;
    return run;
  };
  const result = (plain: boolean): { readonly plain: boolean; readonly longRunBefore: number | undefined } => ({ plain, longRunBefore });
  for (;;) {
    if (end > 0 && isBearerCloser(text[end - 1]!)) { end -= 1; continue; }
    if (units < BEARER_ESCAPE_UNITS_MAX) {
      const run = escapeRunBefore(end);
      if (run > BEARER_ESCAPE_UNITS_MAX) {
        // A run longer than the bound is not counted to its end: the last backslash and the letter are one unit and the backslashes in front of it are closers.
        longRunBefore ??= end - run - 1;
        end -= 2;
        units += 1;
        continue;
      }
      if (run > 0) { end -= run + 1; units += 1; continue; }
    }
    if (units < BEARER_ESCAPE_UNITS_MAX && end >= 3 && text[end - 3] === "%" && text[end - 2] === "2" && text[end - 1] === "0") { end -= 3; units += 1; continue; }
    break;
  }
  // More escape units than the bound after the word: the word is out of reach, so the record fails closed and awaits a value.
  if (units >= BEARER_ESCAPE_UNITS_MAX && (escapeRunBefore(end) > 0 || (end >= 3 && text[end - 3] === "%" && text[end - 2] === "2" && text[end - 1] === "0"))) return result(true);
  const from = Math.max(0, end - 32);
  let tail = text.slice(from, end);
  for (let index = 0; index < tail.length; index += 1) {
    if (tail.charCodeAt(index) > 0x7f) { tail = foldCharacters(tail); break; }
  }
  if (!tail.toLowerCase().includes("bearer")) return result(false);
  if (regExpExec(ENDS_WITH_BEARER, from > 0 ? `\u0001${tail}` : tail) !== null) return result(true);
  // Any other record that ends in the word awaits when an authorization context stands before it (`Authorization => Bearer`, `authorization header Bearer`).
  if (regExpExec(BEARER_WORD_END, tail) === null) return result(false);
  return result(hasAuthorizationContext(text.slice(0, end - 6)));
}

const BACKSLASH_RUN = /\\{2,}/gu;
/** True when a scheme word (`Bearer`, `Basic`) or a credential or header word stands in the last 4096 characters of `before`, read as `hasAuthorizationContext` reads it. */
function hasFailClosedContext(before: string): boolean {
  // The last 4096 characters in front of the run are read, with each run of backslashes read as one backslash (no word is made of them), so the cost is bounded
  // whatever the record holds. They are read as written and with every terminal escape and control character left out (`Ba\x1b[1msic`), as the key patterns
  // read them, and for the short words too (`dbPass`, `AWSKEY`).
  const near = regExpReplace(before.length > BEARER_CONTEXT_DECODE_CHARS ? before.slice(-BEARER_CONTEXT_DECODE_CHARS) : before, BACKSLASH_RUN, "\\");
  for (const text of [near, regExpReplace(near, ESCAPE_OR_CONTROL, "")]) {
    if (hasAuthorizationContext(text, FAIL_CLOSED_CONTEXT) || hasAuthorizationContext(text, FAIL_CLOSED_SHORT_CONTEXT)) return true;
  }
  return false;
}

/**
 * True when the word `authorization` stands in `before`, the text in front of a trailing `Bearer`. The whole text is read as written (one linear pass, no backtracking), and the last
 * `BEARER_CONTEXT_DECODE_CHARS` characters are read as well with the lookalike letters folded and the escape sequences decoded, up to 8 levels, so `Auth\u006frization x Bearer` counts.
 */
function hasAuthorizationContext(before: string, context: RegExp = AUTHORIZATION_CONTEXT): boolean {
  if (regExpExec(context, before) !== null) return true;
  // A control character inside the word is left out (`Author\u0001ization`), as the key patterns do.
  before = regExpReplace(before, CONTEXT_CONTROL_CHARACTERS, "");
  if (regExpExec(context, before) !== null) return true;
  let near = before.length > BEARER_CONTEXT_DECODE_CHARS ? before.slice(-BEARER_CONTEXT_DECODE_CHARS) : before;
  for (let index = 0; index < near.length; index += 1) {
    if (near.charCodeAt(index) > 0x7f) { near = foldCharacters(near); break; }
  }
  let view: EscapeView | undefined = foldNonAscii(near);
  for (let level = 0; view !== undefined && level <= REDACTION_DECODE_LEVELS; level += 1) {
    if (regExpExec(context, view.text) !== null || regExpExec(context, regExpReplace(view.text, CONTEXT_CONTROL_CHARACTERS, "")) !== null) return true;
    view = decodeEscapes(view);
  }
  return false;
}

/** The last characters of a record longer than the redaction input that are read for the end of the record (`password:`, `Authorization: Bearer`). */
const REDACTION_TAIL_CHARS = 512;

/** The record `redactPageLogConsoleText` returns, and whether a value may follow in the next record. */
export function redactPageLogConsoleRecord(value: string): PageLogConsoleRedaction {
  const { text, awaitsValue } = readConsoleRecord(value);
  return { text, awaitsValue };
}

/**
 * The record as `redactPageLogConsoleRecord` reads it, and `plainAwait`: whether the record awaits a value by the plain rules alone (the rules that read a backslash before
 * `n`, `r` or `t` one at a time, read no marked view and read a long backslash run at the end as closers). A record that awaits by them is the one whose wait may take the place
 * of another level's (advanceConsoleValueWait); every other wait is kept apart and never takes a level's place.
 */
function readConsoleRecord(value: string): PageLogConsoleRedaction & { readonly plainAwait: boolean } {
  // Zero-width and other format characters are dropped so they cannot split a key name.
  const full = regExpReplace(regExpReplace(value, FORMAT_CHARACTERS, ""), WHITESPACE_RUN, " ").trim();
  const normalized = full.length > REDACTION_INPUT_MAX_CHARS ? full.slice(0, REDACTION_INPUT_MAX_CHARS) : full;
  const found = firstCredentialCut(normalized);
  // A cut never leaves a part of a URL's authority in the kept text: the projection of the cut prefix would read what is left of it as the host.
  // A cut in a URL path in front of a dot segment replaces the whole URL: the projection of the cut prefix would keep segments the whole URL's dot segments pop.
  const cut = found.cut === undefined ? undefined : cutBeforeDotSegments(normalized, cutOutsideUrlAuthority(normalized, found.cut));
  const redacted = cut === undefined ? projectUrls(normalized) : `${projectUrls(normalized.slice(0, cut))}[REDACTED]`;
  const separatorEnd = endsWithSeparator(normalized);
  const bearerEnd = readBearerEnd(normalized);
  let plainAwait = found.plain.open || (found.plain.cut !== undefined && separatorEnd) || bearerEnd.plain;
  let awaitsValue = found.open || (found.cut !== undefined && separatorEnd) || endsWithBearer(normalized, bearerEnd);
  if (!awaitsValue && full.length > normalized.length) {
    // The kept text is cut at the input bound, but the end of the record is where a value is still to come: the last characters are read too, with one more bounded scan.
    const tail = full.slice(-REDACTION_TAIL_CHARS);
    const tailScan = firstCredentialCut(tail);
    const fullSeparatorEnd = endsWithSeparator(full);
    const fullBearerEnd = readBearerEnd(full);
    awaitsValue = tailScan.open || (tailScan.cut !== undefined && fullSeparatorEnd) || endsWithBearer(full, fullBearerEnd);
    plainAwait = tailScan.plain.open || (tailScan.plain.cut !== undefined && fullSeparatorEnd) || fullBearerEnd.plain;
  } else if (!plainAwait && full.length > normalized.length) {
    const tail = full.slice(-REDACTION_TAIL_CHARS);
    const tailScan = firstCredentialCut(tail);
    plainAwait = tailScan.plain.open || (tailScan.plain.cut !== undefined && endsWithSeparator(full)) || readBearerEnd(full).plain;
  }
  if (full.length === normalized.length) return { text: truncatePageLogText(redacted, OMEGA_BROWSER_PAGE_LOG_CONSOLE_MAX_CHARS), awaitsValue, plainAwait };
  return { text: `${redacted.slice(0, OMEGA_BROWSER_PAGE_LOG_CONSOLE_MAX_CHARS)}\n[omega truncated ${full.length - OMEGA_BROWSER_PAGE_LOG_CONSOLE_MAX_CHARS} chars]`, awaitsValue, plainAwait };
}

/** How long after a record that ends where a value is still to come the next record of the same level is withheld. */
export const OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS = 1000;

/**
 * Keeps one console record of a page. The record that follows one that ends with a credential name and no value is kept as `[REDACTED]` when it has
 * the same level and comes within `OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS` of it, whatever it says, because a page can log a value as a separate call
 * (`console.log("password:")` and then `console.log(value)`). The wait is per level: a record clears only the wait of its own level, so a record of another level
 * is read like any other and does not end it, and a record after the window is read like any other. A withheld record that itself ends where a value is still to come
 * restarts the wait of its own level. `now` is a monotonic time in milliseconds.
 */
export function recordPageConsoleMessage(logs: PageLogs, type: string, text: string, now: number): void {
  const { record, withheld } = advanceConsoleValueWait(logs, type, text, now);
  logs.console.push({ type, text: withheld ? "[REDACTED]" : record.text });
}

/**
 * Reads a console record that is not kept, because it came while a person held control or in the fence after it (the log of that window is not for the
 * model), for the one thing it still decides: whether the next record is withheld. A record that ends where a value is still to come starts the window of its level
 * as `recordPageConsoleMessage` does, and a record of the same level that falls in the window of an earlier one ends it, so the first record kept after the take-over
 * is `[REDACTED]` when the page logged `password:` or `Authorization: Bearer` during it and the value comes at once. Nothing of the record is stored.
 */
export function notePageConsoleMessageDropped(logs: PageLogs, type: string, text: string, now: number): void {
  advanceConsoleValueWait(logs, type, text, now);
}

/** The console wait state: `PageLogs` has it, and the native evidence diagnostics keep one of their own per page. The wait is per level. */
export interface ConsoleValueWait {
  /** The wait the last record started, or `undefined` when it started none. It is a summary: the waits that are read are in `consoleAwaitingByLevel` and `consoleAwaitingApartByLevel`. */
  consoleAwaitingValue: { readonly type: string; readonly at: number } | undefined;
  /**
   * One wait per level, for the records that await by the plain rules (see `readConsoleRecord`): the time of the record that started it. At most `CONSOLE_WAIT_LEVELS_MAX`
   * levels, the oldest dropped first; created when first needed.
   */
  consoleAwaitingByLevel?: Map<string, number>;
  /**
   * One wait per level, for every other record that awaits (a scheme word and a run of backslashes before `n`, `r` or `t`, a marked reading, a long run that fails closed):
   * the time of the record. Kept apart, so such a wait never takes the place of a wait in `consoleAwaitingByLevel`, and never evicted: a wait is dropped only once it is older
   * than the window (it withholds nothing then). At most `CONSOLE_WAIT_LEVELS_MAX` levels, and when all of them wait, a record that starts another such wait starts it for every
   * level (`consoleAwaitingAnyLevelSince`, the latest such time: a record with an earlier clock never moves it back).
   */
  consoleAwaitingApartByLevel?: Map<string, number>;
  /** The time of the last record that started a wait apart while all the levels apart were waiting: every record that comes within the window of it is withheld, whatever its level. */
  consoleAwaitingAnyLevelSince?: number;
}
/** The most levels that wait for a value at once, in each of the two maps. */
const CONSOLE_WAIT_LEVELS_MAX = 32;

/**
 * Moves the wait for a value one record on: reads the record, says whether the wait before it withholds it, and starts the wait the record itself starts.
 * `prepare` runs on the text first (the native evidence diagnostics replace the remembered secret values there, whole, before the redactor cuts, rewrites or collapses the text).
 *
 * A wait of a record that awaits by the plain rules is kept per level with the oldest level dropped first when 32 wait. Any other wait is kept apart in a map of its own that
 * never drops a level, so a wait that only the run, marked or fail-closed rules start never ends a wait of another level: when all 32 levels apart wait, a record that starts
 * another wait apart withholds each record that comes within the window of it, whatever its level. That only withholds more.
 */
export function advanceConsoleValueWait(wait: ConsoleValueWait, type: string, text: string, now: number, prepare?: (text: string) => string): { readonly record: PageLogConsoleRedaction; readonly withheld: boolean } {
  const levels = wait.consoleAwaitingByLevel ??= new Map<string, number>();
  const apart = wait.consoleAwaitingApartByLevel ??= new Map<string, number>();
  // A wait apart that is older than the window withholds nothing any more: it is dropped, so stale levels do not fill the map. A wait from a later time than `now` stays.
  for (const [level, since] of apart) if (now - since > OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS) apart.delete(level);
  if (wait.consoleAwaitingAnyLevelSince !== undefined && now - wait.consoleAwaitingAnyLevelSince > OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS) delete wait.consoleAwaitingAnyLevelSince;
  const waitingSince = levels.get(type);
  const waitingApartSince = apart.get(type);
  // A record clears only the wait of its own level.
  levels.delete(type);
  apart.delete(type);
  wait.consoleAwaitingValue = undefined;
  const read = readConsoleRecord(prepare === undefined ? text : prepare(text));
  const record: PageLogConsoleRedaction = { text: read.text, awaitsValue: read.awaitsValue };
  const inWindow = (since: number | undefined): boolean => since !== undefined && now >= since && now - since <= OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS;
  const withheld = inWindow(waitingSince) || inWindow(waitingApartSince) || inWindow(wait.consoleAwaitingAnyLevelSince);
  if (read.plainAwait) {
    if (levels.size >= CONSOLE_WAIT_LEVELS_MAX) {
      const oldest = levels.keys().next();
      if (oldest.done !== true) levels.delete(oldest.value);
    }
    levels.set(type, now);
  } else if (read.awaitsValue) {
    // The latest of the times, never an earlier one: a record with an earlier `now` does not shorten a window already started.
    if (apart.size >= CONSOLE_WAIT_LEVELS_MAX) wait.consoleAwaitingAnyLevelSince = wait.consoleAwaitingAnyLevelSince === undefined || now > wait.consoleAwaitingAnyLevelSince ? now : wait.consoleAwaitingAnyLevelSince;
    else apart.set(type, now);
  }
  if (read.awaitsValue) wait.consoleAwaitingValue = { type, at: now };
  return { record, withheld };
}

/**
 * The scheme of an absolute URL and every slash and backslash after it (`https://`, `https:\/\/`, `https:///`): the URL parser skips them all after a special scheme,
 * so the authority starts at the first character that is neither.
 */
const URL_AUTHORITY_START = /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]*/u;

/**
 * The cut, moved to the start of the absolute URL it falls in when it falls before the end of that URL's authority (the scheme, the slashes, the userinfo, the
 * host and the port: up to the first `/`, `?` or `#` after the slashes and backslashes that follow the scheme, so a later backslash is read as part of the authority). The prefix in front of such a cut holds
 * a piece of the authority with no `@` after it, which the URL parser reads as a host and the projection keeps (`https://qz9mark.Bearer&bsol;&bsol;nx@h/p` cut
 * at `x`). From the start of the URL on, everything is replaced. A cut after the authority keeps the whole authority, which the projection parses as it would
 * the whole URL (the userinfo is dropped); a cut outside every URL stays. The URLs are found in the text the cut is made in, which is at most 4096 characters.
 */
function cutOutsideUrlAuthority(text: string, cut: number): number {
  // An absolute URL that holds the cut has its scheme, `:` and a slash or a backslash in front of the cut. String tests only: no regular-expression call.
  const before = text.slice(0, cut);
  if (!before.includes(":/") && !before.includes(":\\")) return cut;
  let moved = cut;
  regExpReplace(text, ABSOLUTE_URL, (match: string, offset: number) => {
    if (offset < moved && moved < offset + match.length) {
      const start = regExpExec(URL_AUTHORITY_START, match)?.[0].length ?? 0;
      let end = match.length;
      for (let index = start; index < match.length; index += 1) {
        const character = match[index]!;
        if (character === "/" || character === "?" || character === "#") { end = index; break; }
      }
      if (moved - offset < end) moved = offset;
    }
    return match;
  });
  return moved;
}

/** True for the characters the projection trims from the end of a URL: C0 controls and the blank (credentialSafeUrlOriginAndPath). */
const isTrimmedControl = (character: string): boolean => character.charCodeAt(0) <= 0x20;
/** True for a character the projection may trim from the end of a URL: the trailing punctuation of a URL match (TRAILING_PUNCTUATION), a C0 control or a blank. */
const isTrimmedCharacter = (character: string): boolean => ".,;:!?)]}".includes(character) || isTrimmedControl(character);

/**
 * The cut, moved to the start of the absolute URL it falls in (the whole URL is replaced) when the text the projection reads in front of it ends in that URL's path
 * and the segment that holds that end, or any segment after it up to the end of the path, begins with `.` or `%`: a segment that may be, or may begin with, a dot
 * segment in some spelling (`.`, `..`, `%2e`, `.%2E`, `%2e%2e`, ...); and also when that end is at or before the end of the authority. The text the projection reads
 * ends before the trailing punctuation and C0 controls of the prefix (read here in any mix, which only moves the end earlier). The authority ends where the URL
 * parser ends it for a special scheme: at the first `/`, `\`, `?` or `#` after the slashes and backslashes that follow the scheme. The path ends at the first `?` or
 * `#` after that, or where the URL the projection reads ends (before its trailing punctuation and the C0 controls and blanks the parser trims); its segments are
 * split at `/` and at `\`.
 *
 * Why: the prefix in front of the cut is projected on its own, and projecting a shorter prefix of a URL is not a subset of projecting a longer one. A dot segment
 * after the cut pops segments that the shorter prefix still holds (`https://h/KEEP/Bearer\\nzz/../../x` cut after `n` keeps `/KEEP/Bearer//n`, the whole URL
 * projects to `/x`). Round 10 projects the text in front of its own cut, which is at or after this one and may fall inside any later segment (at an escape still
 * undecoded after the last level, say), and the projection trims trailing punctuation and C0 controls from what it reads: so what round 10 parses as a segment can
 * be any leading part of a segment here. Every spelling of a dot segment begins with `.` or `%`, so when no segment from the end on begins with either, no leading
 * part of one is a dot segment: every longer prefix, round 10's included, resolves the same complete segments in front of the cut and only appends after them,
 * and the kept path is a prefix of each of theirs. Otherwise the whole URL is replaced, and the text in front of it is the same in every longer prefix. The URL
 * is replaced rather than cut to its origin, because a prefix that ends at the authority loses the authority's own trailing punctuation or controls to the trim,
 * and a host or port that does not parse in the whole URL (`QZ9HOST]`, `:8)`, `::`) would parse in it. A cut whose end lies in the query or fragment keeps the
 * whole path, as every longer prefix does: a character that is not trimmed stands between the path and the end.
 */
function cutBeforeDotSegments(text: string, cut: number): number {
  // An absolute URL holds `:` and a slash or a backslash (ABSOLUTE_URL); a text without one has none, and the regular expression is not called. The test reads the
  // whole text, not only the part in front of the cut: a cut inside a URL's scheme, or right after its `:`, has none in front of it, and the URL is still replaced.
  if (!text.includes(":/") && !text.includes(":\\")) return cut;
  let moved = cut;
  regExpReplace(text, ABSOLUTE_URL, (match: string, offset: number) => {
    if (offset < cut && cut < offset + match.length) {
      const at = cut - offset;
      // The URL the projection reads: the match without its trailing punctuation (projectUrls) and then without the C0 controls and blanks at its end
      // (credentialSafeUrlOriginAndPath). A cut in what is left out keeps the whole URL, or pops more of it.
      let length = match.length - (regExpExec(TRAILING_PUNCTUATION, match)?.[0].length ?? 0);
      // Then the C0 controls and blanks at its end, which the projection trims before it parses.
      while (length > 0 && isTrimmedControl(match[length - 1]!)) length -= 1;
      if (at >= length) return match;
      const start = regExpExec(URL_AUTHORITY_START, match)?.[0].length ?? 0;
      let authorityEnd = length;
      for (let index = start; index < length; index += 1) {
        const character = match[index]!;
        if (character === "/" || character === "\\" || character === "?" || character === "#") { authorityEnd = index; break; }
      }
      let pathEnd = length;
      for (let index = authorityEnd; index < length; index += 1) {
        const character = match[index]!;
        if (character === "?" || character === "#") { pathEnd = index; break; }
      }
      // Where the text the projection reads in front of the cut ends: the prefix loses its trailing punctuation and C0 controls too (read here in any mix, which
      // only moves it earlier).
      let end = at;
      while (end > 0 && isTrimmedCharacter(match[end - 1]!)) end -= 1;
      // A prefix that ends at or in the authority would lose punctuation or controls of the authority itself, and a host or port that does not parse in the whole
      // URL could parse in it: the whole URL is replaced.
      if (end <= authorityEnd) { moved = offset; return match; }
      if (end > pathEnd) return match;
      let segmentStart = authorityEnd;
      for (let index = end - 1; index >= authorityEnd; index -= 1) {
        const character = match[index]!;
        if (character === "/" || character === "\\") { segmentStart = index + 1; break; }
      }
      let index = segmentStart;
      while (index <= pathEnd) {
        let segmentEnd = index;
        while (segmentEnd < pathEnd && match[segmentEnd] !== "/" && match[segmentEnd] !== "\\") segmentEnd += 1;
        if (segmentEnd > index && (match[index] === "." || match[index] === "%")) { moved = offset; break; }
        index = segmentEnd + 1;
      }
    }
    return match;
  });
  return moved;
}

function projectUrls(text: string): string {
  return regExpReplace(text, ABSOLUTE_URL, (match) => {
    const trailing = regExpExec(TRAILING_PUNCTUATION, match)?.[0] ?? "";
    const url = regExpReplace(trailing.length > 0 ? match.slice(0, -trailing.length) : match, ESCAPED_SLASH, "/");
    return `${credentialSafeUrlOriginAndPath(url) ?? "[REDACTED-URL]"}${trailing}`;
  });
}

interface EscapeView {
  readonly text: string;
  /** For each character of `text`, the index in the kept text of the character it was decoded from. */
  readonly origin: readonly number[];
  /** For each character of `text`: true when a Hangul filler stood directly before it and was left out. The blank reading puts a space there. */
  readonly fill: readonly boolean[];
}

const isHangulFiller = (code: number): boolean => code === 0x115f || code === 0x1160 || code === 0x3164 || code === 0xffa0;

/** Builds a view piece by piece; a left-out character hands its filler flag to the next character that is kept. */
class ViewBuilder {
  text = "";
  readonly origin: number[] = [];
  readonly fill: boolean[] = [];
  private pending = false;

  /** Appends the characters `from` to `to` (exclusive) of `view` as they are. */
  copy(view: EscapeView, from: number, to: number): void {
    for (let index = from; index < to; index += 1) {
      this.origin.push(view.origin[index]!);
      this.fill.push(view.fill[index]! || this.pending);
      this.pending = false;
    }
    this.text += view.text.slice(from, to);
  }

  /** Appends `out`, written in place of the character of the kept text at `origin`. */
  add(out: string, origin: number): void {
    for (let at = 0; at < out.length; at += 1) {
      this.origin.push(origin);
      this.fill.push(at === 0 && this.pending);
    }
    if (out.length > 0) this.pending = false;
    this.text += out;
  }

  /** Leaves out the characters `from` to `to` (exclusive) of `view`; a filler flag among them passes to the next character. */
  skip(view: EscapeView, from: number, to: number): void {
    for (let index = from; index < to; index += 1) if (view.fill[index]!) this.pending = true;
  }

  /** A filler stood here. */
  markFiller(): void {
    this.pending = true;
  }

  build(): EscapeView {
    return { text: this.text, origin: this.origin, fill: this.fill };
  }
}

/** One decoded character as the matcher reads it: format characters are left out, blanks are one space, the rest is folded to NFKC. */
function foldDecoded(character: string): string {
  const stripped = regExpReplace(regExpReplace(character, FORMAT_CHARACTERS, ""), INVISIBLE_FILLERS, "");
  return stripped === "" ? "" : regExpReplace(foldCharacters(stripped), WHITESPACE_RUN, " ");
}

/** NFKC, and the Turkish dotted capital I and dotless small i written as the letters a case-insensitive match reads (`CREDENTİAL`, `apı_key`). */
function foldCharacters(text: string): string {
  return foldConfusables(text.normalize("NFKC").replaceAll("İ", "I").replaceAll("ı", "i"));
}

/**
 * The text with the characters that NFKC folds (fullwidth letters and the like) replaced, as the first view of the matcher. The Default_Ignorable
 * characters are left out; the four Hangul fillers are left out too, and each leaves a flag on the character after it, for the blank reading.
 */
function foldNonAscii(text: string): EscapeView {
  if (regExpExec(NON_ASCII, text) === null) return { text, origin: Array.from({ length: text.length }, (_unused, at) => at), fill: new Array<boolean>(text.length).fill(false) };
  const builder = new ViewBuilder();
  let index = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    if (isHangulFiller(code)) builder.markFiller();
    else builder.add(code < 0x80 ? character : isDefaultIgnorable(code) ? "" : foldCharacters(character), index);
    index += character.length;
  }
  return builder.build();
}

interface EscapeEdit {
  readonly offset: number;
  readonly length: number;
  readonly out: string;
  readonly filler: boolean;
}

/** The escape sequences of the view that decoding changes: the ones of a printable ASCII character, and of a non-ASCII character NFKC folds or drops. */
function escapeEdits(view: EscapeView): EscapeEdit[] {
  const edits: EscapeEdit[] = [];
  regExpReplace(view.text, ESCAPE_SEQUENCE, (match: string, unicode?: string, unicodeBraced?: string, hexBraced?: string, hex?: string, utf8?: string, percent?: string, decimal?: string, hexEntity?: string, named?: string, jsonControl?: string, octal?: string, offset?: number) => {
    let out: string | undefined;
    if (utf8 !== undefined) {
      try { out = decodeURIComponent(utf8); } catch { out = undefined; }
    } else {
      const digits = unicode ?? unicodeBraced ?? hexBraced ?? hex ?? percent ?? hexEntity;
      let code: number;
      if (octal !== undefined) code = Number.parseInt(octal, 8);
      else if (jsonControl !== undefined) code = jsonControl === "b" || jsonControl === "B" ? 8 : 12;
      else if (named !== undefined) code = NAMED_ENTITIES[named.toLowerCase()] ?? -1;
      else code = digits !== undefined ? Number.parseInt(digits, 16) : Number.parseInt(decimal ?? "", 10);
      // A lone surrogate is kept as it is: two escapes in a row make a pair, and the folding below reads the pair.
      if (code >= 0 && code <= 0x10ffff) out = String.fromCodePoint(code);
    }
    if (out !== undefined && offset !== undefined) {
      const code = out.codePointAt(0)!;
      // ASCII is decoded as it is: a key, a separator, a quote or a blank is made of nothing else, and a control character (`\u001b`, `\u0000`,
      // `\b`) is what the matcher reads as punctuation when it is written raw. A tab, a line break, a vertical tab and a form feed are a space. Any other
      // character is decoded only when matching would read it differently: a format character is left out, a blank is a space
      // and a compatibility character is folded (`%EF%BD%94`, `&#160;`, `&#8203;`). A Hangul filler is left out and flagged.
      const filler = out.length === String.fromCodePoint(code).length && isHangulFiller(code);
      const replacement = filler ? "" : code < 0x80 ? (code === 9 || (code >= 10 && code <= 13) ? " " : out) : foldDecoded(out);
      if (filler || (replacement !== undefined && replacement !== match)) edits.push({ offset, length: match.length, out: replacement, filler });
    }
    return match;
  });
  return edits;
}

/** The text with every escape sequence of a printable ASCII character, and of a non-ASCII character NFKC folds or drops, decoded; undefined when it holds none. */
function decodeEscapes(view: EscapeView): EscapeView | undefined {
  const edits = escapeEdits(view);
  if (edits.length === 0) return undefined;
  const builder = new ViewBuilder();
  let at = 0;
  for (const edit of edits) {
    builder.copy(view, at, edit.offset);
    builder.skip(view, edit.offset, edit.offset + edit.length);
    if (edit.filler) builder.markFiller();
    else builder.add(edit.out, view.origin[edit.offset]!);
    at = edit.offset + edit.length;
  }
  builder.copy(view, at, view.text.length);
  const decoded = builder.build();
  // Characters that the decoding put next to each other (the two halves of a surrogate pair) are folded together.
  const folded = foldNonAscii(decoded.text);
  return folded.text === decoded.text ? decoded : { text: folded.text, origin: folded.origin.map((index) => decoded.origin[index]!), fill: folded.fill.map((flag, index) => flag || decoded.fill[folded.origin[index]!]!) };
}

/** The marked readings: a reading that is one of these is read only when it can move the cut earlier (see firstCredentialCut). */
const MARKED_VIEWS = new WeakSet<EscapeView>();

/** True when the text holds the start of a string control. String tests only: no regular-expression call. */
function hasStringControl(text: string): boolean {
  return text.includes("\x1b]") || text.includes("\x1bP") || text.includes("\x1bX") || text.includes("\x1b^") || text.includes("\x1b_") ||
    text.includes("\x90") || text.includes("\x98") || text.includes("\x9d") || text.includes("\x9e") || text.includes("\x9f");
}

/** True when a string control (OSC, DCS, SOS, PM or APC, in the 7-bit form or the C1 form) starts at `at`. A plain character test: no regular-expression call. The caller asks for a match longer than one character, so the introducer alone (an unterminated sequence is read as the control character and its payload as text) is not marked. */
function startsStringControl(text: string, at: number): boolean {
  const first = text[at];
  if (first === "\x1b") return "]PX^_".includes(text[at + 1] ?? "\n");
  return first !== undefined && "\x90\x98\x9d\x9e\x9f".includes(first);
}
/** The mark that stands for a string control in the marked reading: a character no rule reads as a name, a blank or a separator. */
const STRING_CONTROL_MARK = "\u0000";

/** The view with every match of `pattern` left out (`""`) or read as one blank (`" "`); the view itself when there is none. The kept text still holds them. */
function rewriteMatches(view: EscapeView, pattern: RegExp, replacement: "" | " " | "marked"): EscapeView {
  const found: { offset: number; length: number }[] = [];
  regExpReplace(view.text, pattern, (match: string, offset: number) => {
    found.push({ offset, length: match.length });
    return match;
  });
  if (found.length === 0) return view;
  const builder = new ViewBuilder();
  let at = 0;
  for (const edit of found) {
    builder.copy(view, at, edit.offset);
    builder.skip(view, edit.offset, edit.offset + edit.length);
    if (replacement === " ") builder.add(" ", view.origin[edit.offset]!);
    // A string control (OSC, DCS, SOS, PM, APC) is a blank and a mark: the mark is a value that starts where the sequence starts, so a scheme word or key pattern that ends at the sequence cuts there.
    if (replacement === "marked") builder.add(edit.length > 1 && startsStringControl(view.text, edit.offset) ? ` ${STRING_CONTROL_MARK}` : " ", view.origin[edit.offset]!);
    at = edit.offset + edit.length;
  }
  builder.copy(view, at, view.text.length);
  return builder.build();
}

/** The blank reading of the Hangul fillers: a space where one stood. Undefined when none was left out. */
function blankFillers(view: EscapeView): EscapeView | undefined {
  if (!view.fill.includes(true)) return undefined;
  const plain: EscapeView = { text: view.text, origin: view.origin, fill: view.fill.map(() => false) };
  const builder = new ViewBuilder();
  for (let index = 0; index < view.text.length; index += 1) {
    if (view.fill[index]!) builder.add(" ", view.origin[index]!);
    builder.copy(plain, index, index + 1);
  }
  return builder.build();
}

/**
 * The readings of one decoded text. The Hangul fillers (U+115F, U+1160, U+3164, U+FFA0) are read twice, as left out (so `passㅤword`
 * is `password`) and as a blank (so `tokenㅤQZ9` is a key, a separator and a value); in each of the two, a terminal escape (see
 * TERMINAL_ESCAPE) is read three ways: as it stands, left out (`pa\x1b[1mss` is `pass`) and as one blank (`ok\x1b[0msid=x` is `ok sid=x`).
 * A text with no filler has 3 readings at most, and with no terminal escape just 1.
 */
function readings(view: EscapeView): EscapeView[] {
  const blank = blankFillers(view);
  const out: EscapeView[] = [];
  for (const base of blank === undefined ? [view] : [view, blank]) {
    out.push(base);
    if (regExpExec(ANSI_START, base.text) === null) continue;
    const joined = rewriteMatches(base, ESCAPE_OR_CONTROL, "");
    if (joined === base) continue;
    out.push(joined, rewriteMatches(base, ESCAPE_OR_CONTROL, " "));
    // The marked reading, only for a text that holds a string control: it is a blank and a mark, so a scheme word or a key that ends at the sequence has a value that starts where
    // the sequence starts, whatever control or blank came before it. It is read in addition to the blank reading, which keeps the rules that read a run of blanks and escapes past it.
    if (hasStringControl(base.text)) {
      const marked = rewriteMatches(base, ESCAPE_OR_CONTROL, "marked");
      if (marked.text.includes(STRING_CONTROL_MARK)) {
        MARKED_VIEWS.add(marked);
        out.push(marked);
      }
    }
  }
  return out;
}

/** The match walk of one rule stops after this many matches in a row that do not move the value start earlier: a later match ends later. */
const STALE_MATCH_LIMIT = 16;

/**
 * The index where the value of the first `code=` or `state=` parameter of a URL starts: the name stands right after `?` or `#`, or after `&` or `;`
 * when a `?` or `#` stands before it in the same unbroken run. One pass over the text, whatever the length of the query.
 */
function urlParameterValueStart(text: string): number | undefined {
  if (!text.includes("=")) return undefined;
  const inQuery: boolean[] = [];
  let open = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (/[\s\u0085]/u.test(character)) open = false;
    else if (character === "?" || character === "#") open = true;
    inQuery.push(open);
  }
  URL_PARAMETER.lastIndex = 0;
  for (;;) {
    const found = regExpExec(URL_PARAMETER, text);
    if (found === null) return undefined;
    const before = text[found.index - 1];
    const end = found.index + found[0].length;
    if (end < text.length && (before === "?" || before === "#" || ((before === "&" || before === ";") && inQuery[found.index - 1] === true))) {
      URL_PARAMETER.lastIndex = 0;
      return end;
    }
    URL_PARAMETER.lastIndex = found.index + 1;
  }
}

/**
 * True when a value reads as a credential: a known token prefix; or at least 16 characters of which at least 3 of the 4 kinds (upper case, lower case,
 * digit, anything else) occur; or at least 20 characters that hold both a letter and a digit (a hex or base32 key has two kinds only). A plain word
 * (`enter`, `true`), a number, letters alone, digits alone and a short value do not. Only the first 256 characters are looked at.
 */
function looksLikeCredential(value: string): boolean {
  for (const prefix of KNOWN_TOKEN_PREFIXES) if (value.length > prefix.length && value.startsWith(prefix)) return true;
  if (value.length < BARE_VALUE_MIN_CHARS) return false;
  const kinds = new Set<string>();
  let letter = false;
  let digit = false;
  for (let index = 0; index < value.length && index < BARE_VALUE_MAX_CHARS; index += 1) {
    const code = value.charCodeAt(index);
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    kinds.add(isUpper ? "upper" : isLower ? "lower" : isDigit ? "digit" : "other");
    letter ||= isUpper || isLower;
    digit ||= isDigit;
    if (kinds.size >= 3) return true;
    if (letter && digit && index + 1 >= BARE_VALUE_LETTER_DIGIT_MIN_CHARS) return true;
  }
  return false;
}

/** The index where the value of the first bare `key` or `refresh` that holds a credential-looking value starts. Each match reads at most 257 characters of its value. */
function bareKeyValueStart(text: string): number | undefined {
  BARE_KEY.lastIndex = 0;
  for (;;) {
    const found = regExpExec(BARE_KEY, text);
    if (found === null) break;
    const valueStart = found.index + found[0].length;
    BARE_VALUE.lastIndex = valueStart;
    const value = regExpExec(BARE_VALUE, text)?.[0] ?? "";
    if (looksLikeCredential(value)) {
      BARE_KEY.lastIndex = 0;
      BARE_VALUE.lastIndex = 0;
      return valueStart;
    }
    BARE_KEY.lastIndex = found.index + 1;
  }
  BARE_KEY.lastIndex = 0;
  BARE_VALUE.lastIndex = 0;
  return undefined;
}

interface CredentialScan {
  /** The index in the view where the value after its first credential key or scheme starts, when there is a value. */
  readonly start: number | undefined;
  /** True when a credential key or scheme stands at the very end of the view with no value after it. */
  readonly open: boolean;
}

/** A scan, and the same scan by the plain rules alone: every rule but the scheme rule that reads a run of backslashes before `n`, `r` or `t` as one blank. */
interface CredentialScans extends CredentialScan {
  readonly plain: CredentialScan;
}

const SCAN_RULES: readonly RegExp[] = [CREDENTIAL_KEY, CREDENTIAL_KEY_SHORT, CREDENTIAL_SCHEME_BASE];
const SCAN_RULES_WITH_DOTTED: readonly RegExp[] = [CREDENTIAL_KEY, CREDENTIAL_KEY_SHORT, DOTTED_KEY, CREDENTIAL_SCHEME_BASE];

/**
 * One rule walked over a text, from the smallest value start found so far (`start`) and whether a rule has stood at the very end (`open`). A match that starts
 * early can end after a later one (`<password>x</password>`), so the matches are walked and the walk stops at a match that starts at or after the smallest
 * value start found. A walk that has gone on through many matches without finding an earlier end stops too: each word of a long run of words matches the same
 * run that follows it, and reading it once per word start would make the cost grow faster than the text does.
 */
function walkRule(rule: RegExp, text: string, startIn: number | undefined, openIn: boolean): CredentialScan {
  let start = startIn;
  let open = openIn;
  rule.lastIndex = 0;
  let stale = 0;
  for (;;) {
    const found = regExpExec(rule, text);
    if (found === null) break;
    const end = found.index + found[0].length;
    if (end < text.length && (start === undefined || end < start)) {
      start = end;
      stale = 0;
    } else {
      stale += 1;
      if (end >= text.length) open = true;
    }
    if (start !== undefined && (found.index >= start || stale >= STALE_MATCH_LIMIT)) break;
    rule.lastIndex = found.index + 1;
  }
  rule.lastIndex = 0;
  return { start, open };
}

function scanCredentials(text: string): CredentialScans {
  let start: number | undefined;
  let open = false;
  const parameterStart = urlParameterValueStart(text);
  if (parameterStart !== undefined) start = parameterStart;
  // The bare key and the dotted key need a `=` or a `:` after the name, and the dotted key a `.` before it: a view without them is not looked at for these.
  const hasSeparator = text.includes("=") || text.includes(":");
  const lower = hasSeparator ? text.toLowerCase() : "";
  if (hasSeparator && (lower.includes("key") || lower.includes("refresh"))) {
    const bareStart = bareKeyValueStart(text);
    if (bareStart !== undefined && (start === undefined || bareStart < start)) start = bareStart;
  }
  const rules = hasSeparator && lower.includes(".key") ? SCAN_RULES_WITH_DOTTED : SCAN_RULES;
  for (const rule of rules) ({ start, open } = walkRule(rule, text, start, open));
  const plain: CredentialScan = { start, open };
  // The run rule is walked on its own (not with the start of the rules above), and the earlier of the two starts is taken.
  // It differs from the base rule only after a scheme word and where a run of two or more backslashes stands, so any other text is not walked again.
  const schemeLower = text.includes("\\\\") ? text.toLowerCase() : "";
  if (schemeLower.includes("bearer") || schemeLower.includes("basic")) {
    const run = walkRule(CREDENTIAL_SCHEME_RUN, text, undefined, false);
    if (run.start !== undefined && (start === undefined || run.start < start)) start = run.start;
    open ||= run.open;
  }
  return { start, open, plain };
}

/**
 * The index in the text where the replacement starts: the first character of the value after the first credential key or
 * scheme, looking at the text as written and at its decoded forms, each in the readings of `readings`.
 */
function firstCredentialCut(text: string): { readonly cut: number | undefined; readonly open: boolean; readonly plain: { readonly cut: number | undefined; readonly open: boolean } } {
  let view: EscapeView | undefined = foldNonAscii(text);
  let cut: number | undefined;
  let open = false;
  // The same cut and end by the plain rules (see CredentialScans) in the readings that are not marked: what decides whether a wait may take a level's place (advanceConsoleValueWait).
  let plainCut: number | undefined;
  let plainOpen = false;
  for (let level = 0; view !== undefined && level <= REDACTION_DECODE_LEVELS; level += 1) {
    // Each view is read as it stands (an escape sequence that is not a whole one cannot hide a separator), without its terminal escapes, and with them as blanks.
    for (const candidate of readings(view)) {
      const marked = MARKED_VIEWS.has(candidate);
      // A marked reading can only cut at a mark or later in the text it finds a value in; when the cut found so far is at or before the first mark it adds nothing.
      if (marked && cut !== undefined && cut <= candidate.origin[candidate.text.indexOf(STRING_CONTROL_MARK)]!) continue;
      const scan = scanCredentials(candidate.text);
      if (scan.open) open = true;
      if (scan.start !== undefined) {
        const kept = candidate.origin[scan.start]!;
        if (cut === undefined || kept < cut) cut = kept;
      }
      if (marked) continue;
      if (scan.plain.open) plainOpen = true;
      if (scan.plain.start !== undefined) {
        const kept = candidate.origin[scan.plain.start]!;
        if (plainCut === undefined || kept < plainCut) plainCut = kept;
      }
    }
    if (level < REDACTION_DECODE_LEVELS) {
      view = decodeEscapes(view);
    } else {
      // An escape that is still there after the last decoding cannot be read, so the record is cut at its first character: what follows is not shown.
      const pending = escapeEdits(view)[0];
      if (pending !== undefined) {
        const kept = view.origin[pending.offset]!;
        if (cut === undefined || kept < cut) cut = kept;
        if (plainCut === undefined || kept < plainCut) plainCut = kept;
      }
      view = undefined;
    }
  }
  return { cut, open, plain: { cut: plainCut, open: plainOpen } };
}

/**
 * Console text read back with every absolute URL that `isRefused` judges refused cut to its origin: the page may log the
 * URL of a request the provider refused (`String(url)`, an error that names it), and the path is not for the model.
 */
export function projectRefusedUrlsInText(text: string, isRefused: (url: string) => boolean): string {
  return regExpReplace(text, ABSOLUTE_URL, (match) => {
    const trailing = regExpExec(TRAILING_PUNCTUATION, match)?.[0] ?? "";
    const url = trailing.length > 0 ? match.slice(0, -trailing.length) : match;
    if (!isRefused(url)) return match;
    let origin: string;
    try { origin = new URL(url).origin; } catch { origin = "[REDACTED-URL]"; }
    return `${origin === "null" ? "[REDACTED-URL]" : origin}${trailing}`;
  });
}

/** True when the newest refused document request in the ring is the one the tab shows: the tab's own URL then reveals only its origin. */
export function liveDocumentRefused(ring: PageLogRing<PageRequestEntry>, projectedPageUrl: string, isRefused: (entry: PageRequestEntry) => boolean): boolean {
  const documents = ring.read(0, Number.MAX_SAFE_INTEGER, (entry) => entry.resourceType === "document").entries;
  const newest = documents[documents.length - 1];
  return newest !== undefined && isRefused(newest.value) && newest.value.url === projectedPageUrl;
}
