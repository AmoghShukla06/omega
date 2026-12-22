import type { Frame, JSHandle, Page } from "playwright";

import { totpCode } from "./secret-totp.js";

/** What the host's `secretResolver` is asked: the secret's name and the origin of the page the field is on. */
export interface OmegaBrowserSecretRequest {
  /** The name the model passed to `browser_type_secret`. A name ending `_totp` asks for a base32 seed. */
  readonly name: string;
  /** The origin (scheme, host, port) of the page, read right before the fill. */
  readonly origin: string;
}

/**
 * Trusted host port for `browser_type_secret`: the value for `name` on `origin`, or `undefined` for none. For a name
 * ending `_totp` the value is a base32 seed and the provider types the current code. Only the host decides which
 * origins a secret is for; the provider fills a value only when this returns one for that exact origin.
 */
export type OmegaBrowserSecretResolver = (request: OmegaBrowserSecretRequest) => Promise<string | undefined> | string | undefined;

/** The code the provider types for a `_totp` name. */
export interface OmegaBrowserTotpOptions {
  /** Digits in the code, 6 to 8. @default 6 */
  readonly digits?: number;
  /** The step in seconds, 1 to 300. @default 30 */
  readonly periodSeconds?: number;
}

/**
 * Input of `browser_type_secret`: the secret's name, not its value, and the field to fill, named the way
 * `browser_type` names one: a snapshot `ref`, a `selector`, a `label`, or a `role` with its accessible `name`.
 */
export type OmegaBrowserTypeSecretInput = {
  readonly name: string;
  readonly target: {
    readonly ref?: string;
    readonly selector?: string;
    readonly label?: string;
    readonly role?: string;
    readonly name?: string;
  };
  readonly timeoutMs?: number;
  readonly includeScreenshot?: boolean;
};

/** The fixed refusal of a direct `typeSecret` call when the host supplied no resolver. */
export const OMEGA_BROWSER_SECRETS_UNAVAILABLE_ERROR = "Browser secrets are not available in this deployment: the host supplies no secret resolver.";
/** The fixed refusal when the resolver has no value for this name on this origin, throws, or returns something unusable. */
export const OMEGA_BROWSER_SECRET_NOT_AVAILABLE_ERROR = "No secret is available for this name on this origin; nothing was typed.";
/** The fixed refusal of a name that is not a plain identifier. */
export const OMEGA_BROWSER_SECRET_NAME_ERROR = "browser_type_secret name must be 1 to 128 letters, digits, dots, dashes or underscores.";
/** The fixed refusal when the field is not on the page's own origin. */
export const OMEGA_BROWSER_SECRET_FIELD_ORIGIN_ERROR = "browser_type_secret was not done: the field is not in the page's top frame on the page's origin; nothing was typed.";
/** The fixed refusal, before anyone is asked, when the field is hidden. */
export const OMEGA_BROWSER_SECRET_FIELD_HIDDEN_ERROR = "browser_type_secret was not done: the field is hidden; nothing was typed.";
/** The fixed refusal, before anyone is asked, when the field is disabled or read-only. */
export const OMEGA_BROWSER_SECRET_FIELD_DISABLED_ERROR = "browser_type_secret was not done: the field is disabled or read-only; nothing was typed.";
/** The refusal when the field sits in a form that posts to another origin than the page's. */
export const OMEGA_BROWSER_SECRET_FIELD_ACTION_ERROR = "browser_type_secret was not done: the field's form posts to another origin; nothing was typed.";
/** The fixed refusal, before anyone is asked, when the element cannot take typed text. */
export const OMEGA_BROWSER_SECRET_FIELD_KIND_ERROR = "browser_type_secret was not done: the element is not a text, number or text-area field or an editable region; nothing was typed.";
/** The fixed refusal when the page moved to another origin or the field changed while the value was resolved. */
export const OMEGA_BROWSER_SECRET_MOVED_ERROR = "browser_type_secret was not done: the page or the field changed while the secret was resolved; nothing was typed.";
/** The fixed refusal when the fill did not finish. */
export const OMEGA_BROWSER_SECRET_FILL_ERROR = "browser_type_secret did not finish filling the field; check the field before using it again.";

interface SecretSettings {
  readonly resolver: OmegaBrowserSecretResolver | undefined;
  readonly clock: () => number;
  readonly totp: OmegaBrowserTotpOptions;
  /** Values typed so far in this provider's life, kept only to remove them from what the provider returns, each with the origin it was typed on. */
  readonly entries: Array<{ readonly name: string; readonly value: string; readonly origin?: string }>;
}

const settingsByProvider = new WeakMap<object, SecretSettings>();
const MAX_REMEMBERED = 4_096;
const MAX_CODES_PER_NAME = 4;
const NAME_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-";
const MASK_ATTRIBUTE = "data-omega-secret-mask";

/** The text shown where a secret's value would be. */
export function secretMarker(name: string): string {
  return `<secret:${name}>`;
}

/** Reads the three secret options once, from the options object itself (an inherited property is not an option). */
export function configureSecrets(owner: object, options: object): void {
  const own = (key: string): unknown => (Object.hasOwn(options, key) ? (options as Record<string, unknown>)[key] : undefined);
  const resolver = own("secretResolver");
  if (resolver !== undefined && typeof resolver !== "function") throw new TypeError("Browser secret resolver must be a host-supplied function.");
  const clock = own("secretClock");
  if (clock !== undefined && typeof clock !== "function") throw new TypeError("Browser secret clock must be a function.");
  const totp = own("secretTotp");
  if (totp !== undefined && (typeof totp !== "object" || totp === null || Array.isArray(totp))) throw new TypeError("Browser secretTotp must be an object.");
  const digits = (totp as OmegaBrowserTotpOptions | undefined)?.digits;
  const periodSeconds = (totp as OmegaBrowserTotpOptions | undefined)?.periodSeconds;
  if (digits !== undefined && (!Number.isInteger(digits) || digits < 6 || digits > 8)) throw new RangeError("Browser secretTotp.digits must be 6, 7 or 8.");
  if (periodSeconds !== undefined && (!Number.isInteger(periodSeconds) || periodSeconds < 1 || periodSeconds > 300)) throw new RangeError("Browser secretTotp.periodSeconds must be an integer from 1 to 300.");
  settingsByProvider.set(owner, {
    resolver: resolver as OmegaBrowserSecretResolver | undefined,
    clock: (clock as (() => number) | undefined) ?? Date.now,
    totp: { ...(digits !== undefined ? { digits } : {}), ...(periodSeconds !== undefined ? { periodSeconds } : {}) },
    entries: [],
  });
}

/** True when the host supplied a resolver, so `browser_type_secret` is offered. */
export function secretsEnabled(owner: object): boolean {
  return settingsByProvider.get(owner)?.resolver !== undefined;
}

/** The name, checked: 1 to 128 letters, digits, dots, dashes or underscores. */
export function checkedSecretName(input: unknown): string {
  const value = typeof input === "object" && input !== null ? Object.getOwnPropertyDescriptor(input, "name")?.value as unknown : undefined;
  if (typeof value !== "string" || value.length < 1 || value.length > 128) throw new Error(OMEGA_BROWSER_SECRET_NAME_ERROR);
  for (const character of value) if (!NAME_CHARACTERS.includes(character)) throw new Error(OMEGA_BROWSER_SECRET_NAME_ERROR);
  return value;
}

/**
 * The value to type for `name` on `origin`: the resolver's answer, or for a `_totp` name the current code computed from
 * the seed it answers. Any failure (no answer, a throw, a value that is not a string of 4 or more characters, a value
 * that holds a line feed or a carriage return, a bad seed) is one fixed
 * refusal that carries nothing the resolver said. The seed is not kept.
 */
export async function resolveSecretValue(owner: object, name: string, origin: string): Promise<string> {
  const settings = settingsByProvider.get(owner);
  if (settings?.resolver === undefined) throw new Error(OMEGA_BROWSER_SECRETS_UNAVAILABLE_ERROR);
  let answer: unknown;
  try { answer = await settings.resolver({ name, origin }); } catch { throw new Error(OMEGA_BROWSER_SECRET_NOT_AVAILABLE_ERROR); }
  if (typeof answer !== "string" || answer.length > 4_096) throw new Error(OMEGA_BROWSER_SECRET_NOT_AVAILABLE_ERROR);
  // Masking reads one line at a time, so a value that spans lines (a PEM key, say) could pass it; it is refused.
  if (answer.includes("\n") || answer.includes("\r")) throw new Error(OMEGA_BROWSER_SECRET_NOT_AVAILABLE_ERROR);
  // A value shorter than 4 characters would replace every match inside refs, keys and words, so it is refused.
  if (!name.toLowerCase().endsWith("_totp")) {
    if (answer.length < MIN_SECRET_LENGTH) throw new Error(OMEGA_BROWSER_SECRET_NOT_AVAILABLE_ERROR);
    return answer;
  }
  try { return totpCode(answer, { atMs: settings.clock(), ...settings.totp }); } catch { throw new Error(OMEGA_BROWSER_SECRET_NOT_AVAILABLE_ERROR); }
}

/**
 * Records a value that is about to be typed, so that every later result, error and record has it replaced. `origin` is
 * the origin it is typed on: a screenshot masks the value only in frames of that origin (see `withSecretMask`).
 */
export function rememberSecret(owner: object, name: string, value: string, origin?: string): void {
  const settings = settingsByProvider.get(owner);
  if (settings === undefined || settings.entries.some((entry) => entry.value === value && entry.name === name && entry.origin === origin)) return;
  settings.entries.push({ name, value, ...(origin !== undefined ? { origin } : {}) });
  // A code changes every step: keep the latest few per name so a long session cannot push a static value out of the list.
  if (name.toLowerCase().endsWith("_totp")) {
    const codes = settings.entries.filter((entry) => entry.name === name);
    for (const old of codes.slice(0, Math.max(0, codes.length - MAX_CODES_PER_NAME))) settings.entries.splice(settings.entries.indexOf(old), 1);
  }
  if (settings.entries.length > MAX_REMEMBERED) settings.entries.shift();
}

/** Forgets every remembered value; the provider calls it when it closes. */
export function clearSecrets(owner: object): void {
  const settings = settingsByProvider.get(owner);
  if (settings !== undefined) settings.entries.length = 0;
}

/**
 * The ways the page can spell one value back: as typed, URL-encoded, form-encoded (a space as `+`), JSON-escaped, and
 * HTML-escaped in full, as serialised text (`&`, `<`, `>`) and as a serialised attribute value (`&`, `"`).
 */
function spellings(value: string): string[] {
  const html = value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
  const text = value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  const attribute = value.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;");
  // A recent Chromium also escapes `<` and `>` in a serialised attribute value.
  const angled = attribute.replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  const form = encodeURIComponent(value).replace(/%20/gu, "+");
  // A GET form and `URLSearchParams` (application/x-www-form-urlencoded) also encode `! ' ( ) ~`, which `encodeURIComponent` leaves raw.
  const submitted = new URLSearchParams({ v: value }).toString().slice(2);
  // Lower-case percent hex and a partly encoded address (`/ : @ = , ;` raw, as `encodeURI` leaves them) are also seen in a URL.
  const lower = (text: string): string => text.replace(/%[0-9A-F]{2}/gu, (hex) => hex.toLowerCase());
  const partial = encodeURI(value);
  // The URL parser leaves `|` and other characters raw that no encoder above leaves raw, and encodes a space, `"`, `<`, `>` and a backtick: the path, query and fragment spellings are read from the parser itself.
  const parsed = urlParserSpellings(value);
  return [...new Set([value, encodeURIComponent(value), lower(encodeURIComponent(value)), form, lower(form), submitted, lower(submitted), partial, lower(partial), ...parsed, ...parsed.map(lower), JSON.stringify(value).slice(1, -1), html, text, attribute, angled])].filter((spelling) => spelling.length > 0);
}

/** The path, query and fragment spellings the WHATWG URL serializer gives a value (`new URL()`, and the address a page script sets). */
function urlParserSpellings(value: string): string[] {
  const out: string[] = [];
  const normalized = new Set<string>();
  const read = (build: (text: string) => string, pathLike = false): void => {
    try {
      const spelling = build(value);
      out.push(spelling);
      // A path is also normalised (`\` becomes `/`, dot segments go), so its spelling need not decode back to the value.
      if (pathLike && /\\|(?:^|[\\/])(?:\.|%2e){1,2}(?:[\\/]|$)/iu.test(value)) normalized.add(spelling);
    } catch { /* a value the parser rejects has no such spelling */ }
  };
  read((text) => new URL(`http://h/?${text}`).search.slice(1));
  read((text) => new URL(`http://h/#${text}`).hash.slice(1));
  read((text) => new URL(`http://h/${text}`).pathname.slice(1), true);
  // A spelling the parser cut short (at `?` or `#`), or that is too short to be a safe mask, is not a spelling of the value: only one that decodes back to it (the parser drops tab and newline) is kept.
  // Both sides go through the same run decoder, so a value that holds a literal `%HH` keeps the spelling the parser gave it.
  // A stray `%` that is not an escape stays as it is; only runs of valid escapes are decoded.
  const decoded = (text: string): string => text.replace(/[\t\n\r]/gu, "").replace(/(?:%[0-9A-Fa-f]{2})+/gu, (run) => { try { return decodeURIComponent(run); } catch { return run; } });
  const wanted = decoded(value);
  // The parser strips trailing spaces and control characters from the address it is given, so a spelling of the value without them is still a spelling of it.
  const trimmed = wanted.replace(/[\u0000-\u0020]+$/u, "");
  const decodesBack = (spelling: string): boolean => { const text = decoded(spelling); return text === wanted || text === trimmed; };
  return out.filter((spelling) => spelling.length >= MIN_SECRET_LENGTH && (decodesBack(spelling) || normalized.has(spelling)));
}

/** What a cut leaves after the text it kept: an ellipsis, or the provider's own truncation marker. */
const CUT_FOLLOWERS = ["...", "\u2026", "\n[omega truncated"];
/** The shortest prefix of a value that is masked when a cut follows it. */
export const MIN_SECRET_LENGTH = 4;

/** For each position of `text`, the length of the longest prefix of `pattern` that starts there (Z-function, linear). */
function prefixMatchLengths(pattern: string, text: string): Int32Array {
  const m = pattern.length;
  const codes = new Int32Array(m + 1 + text.length);
  for (let at = 0; at < m; at += 1) codes[at] = pattern.charCodeAt(at);
  codes[m] = -1;
  for (let at = 0; at < text.length; at += 1) codes[m + 1 + at] = text.charCodeAt(at);
  const z = new Int32Array(codes.length);
  for (let at = 1, left = 0, right = 0; at < codes.length; at += 1) {
    let length = at < right ? Math.min(right - at, z[at - left] as number) : 0;
    while (at + length < codes.length && codes[length] === codes[at + length]) length += 1;
    z[at] = length;
    if (at + length > right) { left = at; right = at + length; }
  }
  return z.subarray(m + 1);
}

/** Masks a prefix (4 characters or more) of a spelling that a cut follows, so clipping before scrubbing leaks nothing. Linear in the text. */
function maskCutPrefixes(text: string, spellingList: readonly string[], marker: string, endIsCut = false): string {
  let out = text;
  for (const spelling of spellingList) {
    if (spelling.length <= MIN_SECRET_LENGTH || !out.includes(spelling.slice(0, MIN_SECRET_LENGTH))) continue;
    const lengths = prefixMatchLengths(spelling, out);
    let result = "";
    let copied = 0;
    for (let at = 0; at < out.length;) {
      const length = lengths[at] as number;
      const cutAfter = length >= MIN_SECRET_LENGTH && ((endIsCut && at + length === out.length) || CUT_FOLLOWERS.some((follower) => out.startsWith(follower, at + length)));
      if (length >= MIN_SECRET_LENGTH && length < spelling.length && cutAfter) {
        result += `${out.slice(copied, at)}${marker}`;
        copied = at + length;
        at += length;
      } else {
        at += 1;
      }
    }
    if (copied > 0) out = result + out.slice(copied);
  }
  return out;
}

/** The longest run of URL text that is decoded; a longer run holding a `%` or a `+` is masked whole, any other is checked by the plain match only. */
export const MAX_URL_RUN_LENGTH = 65_536;
/** How many times a run is percent-decoded again before it is judged. */
const MAX_DECODE_DEPTH = 3;

interface PreparedNeedle {
  readonly bytes: Uint8Array;
  readonly fail: Int32Array;
  /** The first bytes, a cheap screen before the linear search. */
  readonly head: Buffer;
  /** The needle as text when it is valid UTF-8 (found in plain text), else undefined. */
  readonly text: string | undefined;
  /** The needle with every space replaced by a plus, and its failure table and head: matched against a level with its spaces replaced the same way, so a space and a plus are equal. Undefined when the needle holds neither, as the exact search covers it. */
  readonly folded: { readonly bytes: Uint8Array; readonly fail: Int32Array; readonly head: Buffer } | undefined;
  /** True when the needle holds a character that ends a run (a space, a quote, `<`, `>`), so a run search cannot find it next to an escape. */
  readonly breaks: boolean;
}
interface PreparedValue { readonly needles: readonly PreparedNeedle[] }
const preparedByValue = new Map<string, PreparedValue>();

/** A copy of the bytes with every space replaced by a plus. */
function foldSpaces(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let at = 0; at < bytes.length; at += 1) out[at] = bytes[at] === 0x20 ? 0x2b : (bytes[at] as number);
  return out;
}

function utf8Bytes(text: string): Uint8Array { return new TextEncoder().encode(text); }

/** WHATWG percent-decode of a byte string: a valid `%HH` becomes that byte, every other byte stays. */
function percentDecodeBytes(input: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let at = 0; at < input.length; at += 1) {
    const byte = input[at] as number;
    if (byte === 0x25 && at + 2 < input.length && hexValue(input[at + 1] as number) >= 0 && hexValue(input[at + 2] as number) >= 0) {
      out.push(hexValue(input[at + 1] as number) * 16 + hexValue(input[at + 2] as number));
      at += 2;
    } else {
      out.push(byte);
    }
  }
  return Uint8Array.from(out);
}

function hexValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  return -1;
}

function failureTable(needle: Uint8Array): Int32Array {
  const fail = new Int32Array(needle.length);
  for (let at = 1, k = 0; at < needle.length; at += 1) {
    while (k > 0 && needle[at] !== needle[k]) k = fail[k - 1] as number;
    if (needle[at] === needle[k]) k += 1;
    fail[at] = k;
  }
  return fail;
}

/**
 * The byte strings that stand for a value in decoded URL text: the value, the value without the tab and newline the URL parser
 * drops, each without the trailing spaces and control characters the parser strips from an address, and each percent-decoded
 * once (a page that writes the value into an address leaves a literal `%HH` of the value as it is).
 */
function preparedValue(value: string): PreparedValue {
  const cached = preparedByValue.get(value);
  if (cached !== undefined) return cached;
  const texts = new Set<string>();
  for (const base of [value, value.replace(/[\t\n\r]/gu, "")]) { texts.add(base); texts.add(base.replace(/[\u0000- ]+$/u, "")); }
  const byteStrings = new Map<string, Uint8Array>();
  for (const text of texts) {
    const raw = utf8Bytes(text);
    for (const bytes of [raw, percentDecodeBytes(raw)]) if (bytes.length >= MIN_SECRET_LENGTH) byteStrings.set(Array.from(bytes).join(","), bytes);
  }
  const strict = new TextDecoder("utf-8", { fatal: true });
  const lenient = new TextDecoder("utf-8");
  const prepared: PreparedValue = {
    needles: [...byteStrings.values()].map((bytes) => {
      let asText: string | undefined;
      try { asText = strict.decode(bytes); } catch { asText = undefined; }
      const foldedBytes = foldSpaces(bytes);
      return { bytes, fail: failureTable(bytes), head: Buffer.from(bytes.subarray(0, 8)), text: asText, folded: bytes.includes(0x20) || bytes.includes(0x2b) ? { bytes: foldedBytes, fail: failureTable(foldedBytes), head: Buffer.from(foldedBytes.subarray(0, 8)) } : undefined, breaks: /[\s"<>]/u.test(lenient.decode(bytes).replace(/[\t\n\r]/gu, "")) };
    }),
  };
  if (preparedByValue.size >= 8_192) preparedByValue.clear();
  preparedByValue.set(value, prepared);
  return prepared;
}

/** One decoding of a run: the bytes, and for each the span of the run's source text that produced it. */
interface RunLevel { readonly bytes: Uint8Array; readonly start: Int32Array; readonly end: Int32Array }

function runIsBreak(code: number, join = true): boolean {
  if (code === 9 || code === 10 || code === 13) return !join;
  if (code === 0x22 || code === 0x3c || code === 0x3e) return true;
  if (code > 32 && code < 127) return false;
  return /\s/u.test(String.fromCharCode(code));
}

/** The run's own text as bytes, tab and newline dropped; each byte keeps its source span. */
function baseLevel(text: string, from: number, to: number): RunLevel {
  const bytes = new Uint8Array((to - from) * 3);
  const start = new Int32Array(bytes.length);
  const end = new Int32Array(bytes.length);
  let count = 0;
  const push = (byte: number, a: number, b: number): void => { bytes[count] = byte; start[count] = a; end[count] = b; count += 1; };
  for (let at = from; at < to; at += 1) {
    const code = text.charCodeAt(at);
    if (code === 9 || code === 10 || code === 13) continue;
    if (code < 0x80) { push(code, at, at + 1); continue; }
    let point = code;
    let width = 1;
    if (code >= 0xd800 && code <= 0xdbff && at + 1 < to && (text.charCodeAt(at + 1) & 0xfc00) === 0xdc00) { point = 0x10000 + ((code - 0xd800) << 10) + (text.charCodeAt(at + 1) - 0xdc00); width = 2; }
    else if (code >= 0xd800 && code <= 0xdfff) point = 0xfffd;
    if (point < 0x800) { push(0xc0 | (point >> 6), at, at + width); push(0x80 | (point & 63), at, at + width); }
    else if (point < 0x10000) { push(0xe0 | (point >> 12), at, at + width); push(0x80 | ((point >> 6) & 63), at, at + width); push(0x80 | (point & 63), at, at + width); }
    else { push(0xf0 | (point >> 18), at, at + width); push(0x80 | ((point >> 12) & 63), at, at + width); push(0x80 | ((point >> 6) & 63), at, at + width); push(0x80 | (point & 63), at, at + width); }
    if (width === 2) at += 1;
  }
  return { bytes: bytes.subarray(0, count), start: start.subarray(0, count), end: end.subarray(0, count) };
}

/** One more percent-decoding of a level, as the URL parser does it (a `+` stays a plus); the span of a byte from an escape covers the whole escape. */
function decodeLevel(level: RunLevel): RunLevel {
  const { bytes, start, end } = level;
  const out = new Uint8Array(bytes.length);
  const outStart = new Int32Array(bytes.length);
  const outEnd = new Int32Array(bytes.length);
  let count = 0;
  for (let at = 0; at < bytes.length; at += 1) {
    const byte = bytes[at] as number;
    if (byte === 0x25 && at + 2 < bytes.length && hexValue(bytes[at + 1] as number) >= 0 && hexValue(bytes[at + 2] as number) >= 0) {
      out[count] = hexValue(bytes[at + 1] as number) * 16 + hexValue(bytes[at + 2] as number);
      outStart[count] = start[at] as number;
      outEnd[count] = end[at + 2] as number;
      at += 2;
    } else {
      out[count] = byte;
      outStart[count] = start[at] as number;
      outEnd[count] = end[at] as number;
    }
    count += 1;
  }
  return { bytes: out.subarray(0, count), start: outStart.subarray(0, count), end: outEnd.subarray(0, count) };
}

function holdsEscape(bytes: Uint8Array): boolean {
  for (let at = 0; at + 2 < bytes.length; at += 1) if (bytes[at] === 0x25 && hexValue(bytes[at + 1] as number) >= 0 && hexValue(bytes[at + 2] as number) >= 0) return true;
  return false;
}

/** Linear search (Knuth-Morris-Pratt) of a needle in a byte string; calls `found` with each start index. */
function searchBytes(hay: Uint8Array, needle: PreparedNeedle, found: (at: number) => void): void {
  const { bytes, fail } = needle;
  for (let at = 0, k = 0; at < hay.length; at += 1) {
    while (k > 0 && hay[at] !== bytes[k]) k = fail[k - 1] as number;
    if (hay[at] === bytes[k]) k += 1;
    if (k === bytes.length) { found(at - bytes.length + 1); k = fail[k - 1] as number; }
  }
}

/** The length of the longest prefix of the needle that the end of the byte string spells (the Knuth-Morris-Pratt state at the end). */
function tailPrefixLength(hay: Uint8Array, bytes: Uint8Array, fail: Int32Array): number {
  let k = 0;
  for (let at = 0; at < hay.length; at += 1) {
    while (k > 0 && (k === bytes.length || hay[at] !== bytes[k])) k = fail[k - 1] as number;
    if (hay[at] === bytes[k]) k += 1;
  }
  return k;
}

interface MaskSpan { start: number; end: number; names: Set<string> }
/** The name on a mask of a whole run: it names no secret, since the run may hold none. */
const URL_RUN_NAME = "url-run";
const HTML_ENTITY = /&(?:amp|quot|lt|gt|#39);/gu;
const ENTITY_TEXT: Readonly<Record<string, string>> = { "&amp;": "&", "&quot;": '"', "&lt;": "<", "&gt;": ">", "&#39;": "'" };

/** A run of URL text found in a text: its span, whether it holds a `%` or a `+`, and whether it holds a tab or newline. */
interface UrlRun { readonly from: number; readonly to: number; readonly escape: boolean; readonly lines: boolean }

/** The runs of URL text in `text[lo, hi)`. A run of joined lines (tab and newline read as dropped) longer than the cap is read line by line. */
function urlRuns(text: string, lo: number, hi: number, join: boolean, out: UrlRun[]): void {
  let at = lo;
  while (at < hi) {
    if (runIsBreak(text.charCodeAt(at), join)) { at += 1; continue; }
    let to = at;
    let escape = false;
    let lines = false;
    while (to < hi && !runIsBreak(text.charCodeAt(to), join)) {
      const code = text.charCodeAt(to);
      if (code === 0x25 || code === 0x2b) escape = true; else if (code === 9 || code === 10 || code === 13) lines = true;
      to += 1;
    }
    if (join && lines && to - at > MAX_URL_RUN_LENGTH) urlRuns(text, at, to, false, out); else out.push({ from: at, to, escape, lines });
    at = to;
  }
}

/** Every start of a needle's text in a text, in linear time (Knuth-Morris-Pratt over UTF-16 code units). */
function searchText(text: string, needle: string, found: (at: number) => void): void {
  const fail = new Int32Array(needle.length);
  for (let at = 1, k = 0; at < needle.length; at += 1) {
    while (k > 0 && needle.charCodeAt(at) !== needle.charCodeAt(k)) k = fail[k - 1] as number;
    if (needle.charCodeAt(at) === needle.charCodeAt(k)) k += 1;
    fail[at] = k;
  }
  for (let at = 0, k = 0; at < text.length; at += 1) {
    while (k > 0 && text.charCodeAt(at) !== needle.charCodeAt(k)) k = fail[k - 1] as number;
    if (text.charCodeAt(at) === needle.charCodeAt(k)) k += 1;
    if (k === needle.length) { found(at - needle.length + 1); k = fail[k - 1] as number; }
  }
}

/** A text with its HTML entities (`&amp;`, `&quot;`, `&lt;`, `&gt;`, `&#39;`) decoded, and for each character of it the source span it came from. */
function entityView(text: string): { view: string; start: Int32Array; end: Int32Array } | undefined {
  if (!text.includes("&")) return undefined;
  const parts: string[] = [];
  const start = new Int32Array(text.length);
  const end = new Int32Array(text.length);
  let count = 0;
  let copied = 0;
  let changed = false;
  HTML_ENTITY.lastIndex = 0;
  for (let match = HTML_ENTITY.exec(text); match !== null; match = HTML_ENTITY.exec(text)) {
    changed = true;
    for (let at = copied; at < match.index; at += 1) { start[count] = at; end[count] = at + 1; count += 1; }
    parts.push(text.slice(copied, match.index), ENTITY_TEXT[match[0]] as string);
    start[count] = match.index; end[count] = match.index + match[0].length; count += 1;
    copied = match.index + match[0].length;
  }
  if (!changed) return undefined;
  for (let at = copied; at < text.length; at += 1) { start[count] = at; end[count] = at + 1; count += 1; }
  parts.push(text.slice(copied));
  return { view: parts.join(""), start: start.subarray(0, count), end: end.subarray(0, count) };
}

/** Where a page-side cut can end a run: before a follower of a cut, and at the end of the text when the end is a cut. */
function cutPositions(text: string, endIsCut: boolean): number[] {
  const out: number[] = [];
  for (const follower of CUT_FOLLOWERS) for (let at = text.indexOf(follower); at !== -1; at = text.indexOf(follower, at + 1)) out.push(at);
  if (endIsCut) out.push(text.length);
  return out;
}

interface PreparedEntry { readonly name: string; readonly needles: readonly PreparedNeedle[] }

/**
 * Finds the spans of `text` that hold a remembered value in URL text, by decoding it (up to 3 times, as the URL parser does
 * a percent escape, a `+` kept) and matching the value's bytes in the result, once exactly and once with a space and a plus
 * equal, not by listing the spellings a page can write. A span is the source characters that produced the matched bytes,
 * whole `%HH` escapes. Searches: the plain text (the value, the value without the trailing spaces and the tab and newline the URL parser
 * drops, and the value as one decoding of it); each run of URL text (anything but whitespace, `"`, `<` and `>`) that holds a `%`, a `+`, a tab
 * or a newline, decoded; for a value that holds a space, a quote, `<` or `>`, each line that holds a `%` or a `+`, decoded as one run, in
 * overlapping windows when the line is over the cap; and the end of each run that a page-side cut ends (`cuts`), where a tail of 4 bytes or
 * more that spells the start of a value is a span. A run over the cap that holds a `%` or a `+`, and a run that still holds an escape
 * after the last decoding, is a span named `url-run`; a longer run with neither is checked by the plain search only.
 * Not covered: the legacy `%uXXXX` spelling and single-byte (latin-1) percent encodings of a non-ASCII value.
 */
function collectSpans(prepared: readonly PreparedEntry[], text: string, add: (start: number, end: number, name: string) => void, cuts: { readonly endIsCut: boolean; readonly only: boolean }): void {
  const search = (level: RunLevel, breaksOnly: boolean): void => {
    const hay = Buffer.from(level.bytes.buffer, level.bytes.byteOffset, level.bytes.length);
    let foldedHay: Buffer | undefined;
    for (const entry of prepared) for (const needle of entry.needles) {
      if ((breaksOnly && !needle.breaks) || needle.bytes.length > level.bytes.length) continue;
      const found = (index: number): void => add(level.start[index] as number, level.end[index + needle.bytes.length - 1] as number, entry.name);
      if (hay.indexOf(needle.head) !== -1) searchBytes(level.bytes, needle, found);
      if (needle.folded !== undefined) {
        foldedHay ??= Buffer.from(foldSpaces(level.bytes));
        if (foldedHay.indexOf(needle.folded.head) !== -1) searchBytes(foldedHay, { ...needle, bytes: needle.folded.bytes, fail: needle.folded.fail }, found);
      }
    }
  };
  const decodeAll = (from: number, to: number, breaksOnly: boolean, escape: boolean): void => {
    let level = baseLevel(text, from, to);
    search(level, breaksOnly);
    // A run with no `%` or `+` has nothing to decode: only its own text, with tab and newline dropped, is searched.
    if (!escape) return;
    for (let depth = 1; depth <= MAX_DECODE_DEPTH; depth += 1) { level = decodeLevel(level); search(level, breaksOnly); }
    if (!breaksOnly && holdsEscape(level.bytes)) add(from, to, URL_RUN_NAME);
  };
  if (!cuts.only) {
    for (const entry of prepared) for (const needle of entry.needles) {
      if (needle.text === undefined || !text.includes(needle.text)) continue;
      const length = needle.text.length;
      searchText(text, needle.text, (index) => add(index, index + length, entry.name));
    }
    const runs: UrlRun[] = [];
    urlRuns(text, 0, text.length, true, runs);
    for (const run of runs) {
      if (!run.escape && !run.lines) continue;
      if (run.to - run.from > MAX_URL_RUN_LENGTH) { if (run.escape) add(run.from, run.to, URL_RUN_NAME); continue; }
      decodeAll(run.from, run.to, false, run.escape);
    }
    const breakNeedleBytes = Math.max(0, ...prepared.flatMap((entry) => entry.needles.filter((needle) => needle.breaks).map((needle) => needle.bytes.length)));
    if (breakNeedleBytes > 0) {
      // One byte can come from 9 source characters at depth 3 (`%252525XX`), so windows of a long line overlap by that much of the longest needle.
      const overlap = 9 * breakNeedleBytes + 9;
      const windowLength = Math.max(MAX_URL_RUN_LENGTH, 2 * overlap);
      for (let from = 0; from < text.length;) {
        let to = from;
        let escape = false;
        while (to < text.length && text.charCodeAt(to) !== 10 && text.charCodeAt(to) !== 13) { const code = text.charCodeAt(to); if (code === 0x25 || code === 0x2b) escape = true; to += 1; }
        if (escape) {
          for (let windowFrom = from; windowFrom < to; windowFrom += windowLength - overlap) {
            const windowTo = Math.min(to, windowFrom + windowLength);
            decodeAll(windowFrom, windowTo, true, true);
            if (windowTo === to) break;
          }
        }
        from = to + 1;
      }
    }
  }
  // A tail that spells the start of a needle holds at most as many bytes as the needle, and one byte can come from 9 source characters at depth 3.
  const tailSpan = Math.min(MAX_URL_RUN_LENGTH, 9 * Math.max(MIN_SECRET_LENGTH, ...prepared.flatMap((entry) => entry.needles.map((needle) => needle.bytes.length))) + 9);
  for (const position of cutPositions(text, cuts.endIsCut)) {
    let from = position;
    while (from > 0 && position - from < tailSpan && !runIsBreak(text.charCodeAt(from - 1))) from -= 1;
    if (position - from < MIN_SECRET_LENGTH) continue;
    let level = baseLevel(text, from, position);
    for (let depth = 0; depth <= MAX_DECODE_DEPTH; depth += 1) {
      if (depth > 0) level = decodeLevel(level);
      if (level.bytes.length === 0) break;
      for (const entry of prepared) for (const needle of entry.needles) {
        const sources: Array<{ readonly bytes: Uint8Array; readonly fail: Int32Array; readonly hay: Uint8Array }> = [{ bytes: needle.bytes, fail: needle.fail, hay: level.bytes }];
        if (needle.folded !== undefined) sources.push({ bytes: needle.folded.bytes, fail: needle.folded.fail, hay: foldSpaces(level.bytes) });
        for (const source of sources) {
          const length = tailPrefixLength(source.hay, source.bytes, source.fail);
          if (length >= MIN_SECRET_LENGTH) add(level.start[level.bytes.length - length] as number, level.end[level.bytes.length - 1] as number, entry.name);
        }
      }
    }
  }
}

function maskUrlRuns(entries: readonly { readonly name: string; readonly value: string }[], text: string, cuts: { readonly endIsCut: boolean; readonly only: boolean } = { endIsCut: false, only: false }): string {
  const prepared = entries.map((entry) => ({ name: entry.name, needles: preparedValue(entry.value).needles })).filter((entry) => entry.needles.length > 0);
  if (prepared.length === 0) return text;
  const spans: MaskSpan[] = [];
  const addTo = (start: number, end: number, name: string): void => { spans.push({ start, end, names: new Set([name]) }); };
  collectSpans(prepared, text, addTo, cuts);
  // The same search on the text with its HTML entities decoded: a page can write `&amp;` and `%20` in one attribute value.
  const entities = cuts.only ? undefined : entityView(text);
  if (entities !== undefined) collectSpans(prepared, entities.view, (start, end, name) => addTo(entities.start[start] as number, entities.end[end - 1] as number, name), { endIsCut: false, only: false });
  if (spans.length === 0) return text;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: MaskSpan[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start < last.end) { last.end = Math.max(last.end, span.end); for (const name of span.names) last.names.add(name); } else merged.push({ start: span.start, end: span.end, names: new Set(span.names) });
  }
  let out = "";
  let copied = 0;
  for (const span of merged) {
    out += text.slice(copied, span.start) + [...span.names].map(secretMarker).join("");
    copied = span.end;
  }
  return out + text.slice(copied);
}

function scrubText(settings: SecretSettings, text: string): string {
  let out = maskUrlRuns(settings.entries, text, { endIsCut: false, only: false });
  const pairs = settings.entries.flatMap((entry) => spellings(entry.value).map((spelling) => ({ spelling, marker: secretMarker(entry.name) })));
  pairs.sort((a, b) => b.spelling.length - a.spelling.length);
  for (const pair of pairs) if (out.includes(pair.spelling)) out = out.split(pair.spelling).join(pair.marker);
  for (const entry of settings.entries) out = maskCutPrefixes(out, spellings(entry.value), secretMarker(entry.name));
  return out;
}

/**
 * Masks the end of a text that a page-side cut ended (a value of the maximum length): when the text ends inside a
 * spelling of a remembered value, 4 characters or more of it, that end is replaced by the marker. The page cuts these
 * values with nothing after them, so the follower-based mask would not see the cut.
 */
export function maskCutEnd(owner: object, text: string): string {
  const settings = settingsByProvider.get(owner);
  if (settings === undefined || settings.entries.length === 0) return text;
  let out = maskUrlRuns(settings.entries, text, { endIsCut: true, only: true });
  for (const entry of settings.entries) out = maskCutPrefixes(out, spellings(entry.value), secretMarker(entry.name), true);
  return out;
}

/**
 * Replaces every remembered value in a result, record or error message (strings in objects and arrays) with its marker.
 * Only the result's own top-level `screenshot` and `screenshotContext` image fields are left alone (their pixels are masked
 * when captured); a key the model chose, at any depth, is scrubbed.
 */
export function scrubSecrets<T>(owner: object, value: T): T {
  const settings = settingsByProvider.get(owner);
  if (settings === undefined || settings.entries.length === 0) return value;
  const walk = (node: unknown, key: string | undefined, depth: number): unknown => {
    if (typeof node === "string") return depth === 1 && (key === "screenshot" || key === "screenshotContext") ? node : scrubText(settings, node);
    if (Array.isArray(node)) return node.map((item) => walk(item, undefined, depth + 1));
    if (node !== null && typeof node === "object" && !ArrayBuffer.isView(node)) {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [scrubText(settings, k), walk(v, k, depth + 1)]));
    }
    return node;
  };
  return walk(value, undefined, 0) as T;
}

/** An error whose message has the remembered values replaced; the same error when it had none. */
export function scrubbedError(owner: object, error: unknown): unknown {
  if (typeof error === "string") return scrubSecrets(owner, error);
  if (!(error instanceof Error)) return error;
  const message = scrubSecrets(owner, error.message);
  if (message === error.message) return error;
  const copy = new Error(message);
  copy.name = error.name;
  return copy;
}

/** The refusal of a capture when a frame shows a remembered value outside the origins it was typed on. */
export class SecretShownElsewhereError extends Error {
  constructor() {
    super("The screenshot was not taken: a frame shows a remembered secret outside the origin it was typed on.");
    this.name = "SecretShownElsewhereError";
  }
}

/**
 * The refusal of a capture when a frame of the page changed while it was read, marked or captured, on the retry too, or
 * when a frame did not keep its marks.
 */
export class PageChangedWhileMaskedError extends Error {
  constructor() {
    super("The screenshot was not taken: the page changed while it was being masked and captured.");
    this.name = "PageChangedWhileMaskedError";
  }
}

/**
 * What a frame hands out: the elements that show text, and their texts packed as one string. `sizes` lists, for each
 * element, how many texts it has and then the length of each; the texts follow one another in `text`.
 */
interface ShownTexts { readonly elements: Element[]; readonly packed: { readonly text: string; readonly sizes: string } }

/**
 * Runs in a frame and is given nothing: each element that shows text (a field's value, or its own text) with that text,
 * in one pass. The text of a `script`, `noscript` or `template` that has no box on the page, and does not hand its content
 * to its parent with `display: contents`, is left out: it is never drawn (a `noscript` has no box while scripts run). The
 * text of a `style` is always read: a rule in it can draw its text with `content`, though the element has no box.
 */
function shownTexts(): ShownTexts {
  const elements: Element[] = [];
  const parts: string[] = [];
  const sizes: number[] = [];
  const undrawn = (element: Element): boolean => {
    switch (element.localName) {
      case "script":
      case "noscript":
      case "template":
        return element.getClientRects().length === 0 && getComputedStyle(element).display !== "contents";
      default:
        return false;
    }
  };
  const visit = (root: ParentNode): void => {
    for (const element of Array.from(root.querySelectorAll("*"))) {
      const own: string[] = [];
      if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") own.push((element as HTMLInputElement).value);
      if (!undrawn(element)) for (const child of Array.from(element.childNodes)) if (child.nodeType === 3 && child.nodeValue) own.push(child.nodeValue);
      let shows = false;
      for (const text of own) if (text.length > 0) shows = true;
      if (shows) {
        elements.push(element);
        sizes.push(own.length);
        for (const text of own) { sizes.push(text.length); parts.push(text); }
      }
      if (element.shadowRoot !== null) visit(element.shadowRoot);
    }
  };
  visit(document);
  return { elements, packed: { text: parts.join(""), sizes: sizes.join(",") } };
}

/** The texts of each element `shownTexts` found, unpacked here; `undefined` when what the frame handed out is not well formed. */
function unpackedTexts(packed: unknown): string[][] | undefined {
  if (packed === null || typeof packed !== "object") return undefined;
  const { text, sizes } = packed as { text?: unknown; sizes?: unknown };
  if (typeof text !== "string" || typeof sizes !== "string") return undefined;
  const numbers = sizes === "" ? [] : sizes.split(",").map(Number);
  const texts: string[][] = [];
  let at = 0;
  for (let index = 0; index < numbers.length;) {
    const count = numbers[index++]!;
    if (!Number.isSafeInteger(count) || count < 0 || index + count > numbers.length) return undefined;
    const own: string[] = [];
    for (let part = 0; part < count; part += 1) {
      const length = numbers[index++]!;
      if (!Number.isSafeInteger(length) || length < 0 || at + length > text.length) return undefined;
      own.push(text.slice(at, at + length));
      at += length;
    }
    texts.push(own);
  }
  return at === text.length ? texts : undefined;
}

/** Runs in a frame: sets or removes the mask mark on the elements `shownTexts` found at `hits`. */
function markShown(found: ShownTexts, arg: { readonly hits: readonly number[]; readonly attribute: string; readonly on: boolean }): void {
  for (const index of arg.hits) {
    const element = found.elements[index];
    if (arg.on) element?.setAttribute(arg.attribute, ""); else element?.removeAttribute(arg.attribute);
  }
}

/** The http(s) origin of a frame's address, from the driver; `undefined` for any other address. */
function frameOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch { return undefined; }
}

type KnownValues = ReadonlyMap<string, { readonly spellings: string[]; readonly origins: Set<string | undefined> }>;

type MaskedOutcome<T> = { readonly changed: true } | { readonly changed: false; readonly pixels: T; readonly elsewhere: boolean };

/** How long a retry waits, at most, for the frames of a page that changed to finish loading. */
const SETTLE_TIMEOUT_MS = 2_000;

/**
 * One pass of `withSecretMask`: read every frame, mark, capture, then check that the page is still the one that was
 * read. `changed` means the pixels were dropped (or not taken) because a frame navigated, reloaded, appeared, went away
 * or could not be read while the pass ran. A frame that did not keep its marks is not a change: it throws a
 * `PageChangedWhileMaskedError`, because only a frame that shows a typed value is ever marked, and a second capture would
 * tell every other frame that one does.
 */
async function maskedCapture<T>(page: Page, known: KnownValues, capture: (extra: { mask?: ReturnType<Page["locator"]>[] }) => Promise<T>): Promise<MaskedOutcome<T>> {
  const rows = [...known.values()];
  // A frame that appears, goes away or navigates while the pass runs may be on screen unread, even when it is gone again
  // before the check after the capture.
  let changed = false;
  const change = (): void => { changed = true; };
  let lost = false;
  page.on("frameattached", change).on("framedetached", change).on("framenavigated", change);
  const frames = page.frames();
  const urls = frames.map((frame) => frame.url());
  const read: Array<{ readonly frame: Frame; readonly shown: JSHandle<ShownTexts>; readonly hits: number[] }> = [];
  let elsewhere = false;
  try {
    for (const [position, frame] of frames.entries()) {
      let shown: JSHandle<ShownTexts> | undefined;
      let texts: string[][] | undefined;
      try {
        shown = await frame.evaluateHandle(shownTexts);
        texts = unpackedTexts(await shown.evaluate((found) => found.packed));
        if (texts === undefined) throw new Error("The frame's texts are not well formed");
      } catch {
        await shown?.dispose().catch(() => undefined);
        // A frame that was removed shows nothing. Any other frame that cannot be read may show a page that was never
        // read (its document went away while it was read): its pixels are not taken.
        if (frame.isDetached()) continue;
        return { changed: true };
      }
      const hits: number[] = [];
      read.push({ frame, shown, hits });
      // A frame that navigated while it was read may have handed out the texts of another page: read the page again.
      if (frame.url() !== urls[position]) return { changed: true };
      const origin = frameOrigin(urls[position]!);
      for (const [index, own] of texts.entries()) {
        const holders = rows.filter((row) => own.some((text) => row.spellings.some((spelling) => text.includes(spelling))));
        // Marked for the values typed on this origin alone, so the marks never depend on what was typed elsewhere.
        if (holders.some((row) => origin !== undefined && row.origins.has(origin))) hits.push(index);
        if (holders.some((row) => origin === undefined || !row.origins.has(origin))) elsewhere = true;
      }
    }
    const marked = read.filter((entry) => entry.hits.length > 0);
    // A frame that could not be marked shows the value unmasked: the capture still runs, as on any pass, and its pixels
    // are dropped.
    for (const { shown, hits } of marked) {
      try {
        await shown.evaluate(markShown, { hits, attribute: MASK_ATTRIBUTE, on: true });
      } catch { lost = true; }
    }
    // Around a masked capture, and only then, Playwright clears its highlights in every frame, page script's world
    // included. The main frame is always in the mask (its locator matches nothing unless that frame is marked), so every
    // frame sees the same capture whether or not another frame showed a typed value.
    const masked = new Set([page.mainFrame(), ...marked.map(({ frame }) => frame)]);
    const pixels = await capture({ mask: [...masked].map((frame) => frame.locator(`[${MASK_ATTRIBUTE}]`)) });
    // The marks are on the documents that were read. A frame that navigated or reloaded before the pixels were taken may
    // show a page that was never read or marked: every handle must still reach its document, and the frames and their
    // addresses must be the ones that were read. The mask must still find every element marked: the driver counts them,
    // out of reach of the page's script, so a mark the page did not take, or an element it replaced, is missed here. Every
    // frame is checked, marked or not.
    for (const { frame, shown, hits } of read) {
      try {
        await shown.evaluate(() => 0);
      } catch { changed = true; continue; }
      const kept = await frame.locator(`[${MASK_ATTRIBUTE}]`).count().catch(() => 0);
      if (kept < hits.length) lost = true;
    }
    const now = page.frames();
    if (now.length !== frames.length || now.some((frame, position) => frame !== frames[position] || frame.url() !== urls[position])) changed = true;
    if (changed) return { changed: true };
    if (lost) throw new PageChangedWhileMaskedError();
    return { changed: false, pixels, elsewhere };
  } finally {
    page.off("frameattached", change).off("framedetached", change).off("framenavigated", change);
    for (const { shown, hits } of read) {
      if (hits.length > 0) await shown.evaluate(markShown, { hits, attribute: MASK_ATTRIBUTE, on: false }).catch(() => undefined);
      await shown.dispose().catch(() => undefined);
    }
  }
}

/**
 * Runs a capture of the page's pixels with every element that shows a remembered value masked: a field whose value holds
 * it, and an element whose own text holds it (a page that echoes the field). No value goes into the page: each frame
 * hands its texts out and the match is made here, so a page script sees only which of its own elements are masked. An
 * element is masked only in a frame of an origin the value was typed on. When a frame of any other origin shows it, every
 * frame is still read, marked and captured exactly as if it did not, and only then are the pixels dropped with a
 * `SecretShownElsewhereError`: no frame can learn whether a guess was typed. The capture is always masked, so the
 * highlights Playwright clears in every frame are cleared alike. The marks are removed afterwards. Without a
 * remembered value nothing is touched.
 *
 * After the capture the page is checked: when a frame navigated, reloaded, appeared or went away while it was read,
 * marked or captured, or a frame could not be read, the pixels are dropped (they may show a value that was never masked)
 * and the whole pass runs once more. A page that does so again is refused with a `PageChangedWhileMaskedError`. So is a
 * page that did not change but whose frame did not keep its marks, after that one capture: a second one would tell the
 * other frames that a guess was typed.
 */
export async function withSecretMask<T>(owner: object, page: Page, capture: (extra: { mask?: ReturnType<Page["locator"]>[] }) => Promise<T>): Promise<T> {
  const settings = settingsByProvider.get(owner);
  if (settings === undefined || settings.entries.length === 0) return capture({});
  // One row per remembered value, with every origin it was typed on.
  const known = new Map<string, { readonly spellings: string[]; readonly origins: Set<string | undefined> }>();
  for (const entry of settings.entries) {
    const row = known.get(entry.value) ?? { spellings: spellings(entry.value), origins: new Set<string | undefined>() };
    row.origins.add(entry.origin);
    known.set(entry.value, row);
  }
  const first = await maskedCapture(page, known, capture);
  let outcome = first;
  if (first.changed) {
    // Give the frames that changed a moment to finish loading, so the retry reads the page they now show.
    await Promise.all(page.frames().map((frame) => frame.waitForLoadState("domcontentloaded", { timeout: SETTLE_TIMEOUT_MS }).catch(() => undefined)));
    outcome = await maskedCapture(page, known, capture);
  }
  if (outcome.changed) throw new PageChangedWhileMaskedError();
  if (outcome.elsewhere) throw new SecretShownElsewhereError();
  return outcome.pixels;
}
