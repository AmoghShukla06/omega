/**
 * What a failed OAuth token exchange or refresh shows of the token endpoint's answer (CLI side; the core package
 * holds the same screen for its own token endpoints in packages/core/src/token-endpoint-error-body.ts).
 *
 * A token endpoint's error body can echo what the request sent it: a client secret, an authorization code, a PKCE
 * verifier or a refresh token. The first {@link TOKEN_ERROR_BODY_READ_LIMIT} bytes of the body are read, every spelling of
 * the request's own secret values is masked (raw, JSON-escaped, percent-encoded and form-encoded), then every secret
 * shape `redactSecretsInText` knows, then it is cut for display. When a value is still in the screened text in any
 * letter case (a value under 8 characters is not masked in place, so it lands here), or the screen fails, the whole
 * body is withheld. A body that cannot be read gives a constant text.
 *
 * The withhold looks for a value in decoded copies of the screened text: JSON escapes, HTML numeric and named
 * references and percent escapes (escape by escape, so an invalid byte does not stop the rest of its run) are undone
 * layer after layer, up to 8 rounds, and each copy is also searched with control, format and other
 * default-ignorable characters and ANSI escapes stripped (NUL, zero-width, UTF-16 interleaving). Limits, not
 * screened: a value echoed base64-wrapped or in an encoding the screen does not decode (one outside that list, or under
 * more than 8 layers), and a partial echo (a substring of a value, as a server that quotes only part of a credential
 * gives), are shown as the server wrote them.
 */
import { maskKnownSecretSpellings, redactSecretsInText, secretValueSpellingsOf, secretValueSpellingsWithPercentForm } from "@omega/core";
import { DISPLAY_CUT_PREFIX_MIN, displayText, maskForDisplay, normalisedForDisplay } from "../display-cut.js";
import { setImmediate as nextTurn } from "node:timers/promises";

/** Bytes of an error body read before screening; the rest is not read, so a large body costs no screening time. */
export const TOKEN_ERROR_BODY_READ_LIMIT = 64 * 1024;
/** Text in place of a body that could not be read. */
export const TOKEN_ERROR_BODY_UNREADABLE = "[body unreadable]";
/** Text in place of a body that still carried a request secret after screening. */
export const TOKEN_ERROR_BODY_WITHHELD = "[body withheld]";

/**
 * The first {@link TOKEN_ERROR_BODY_READ_LIMIT} bytes of `response`'s body as text, or undefined when it cannot be read.
 * The body is read through its stream up to the cap and the rest of the stream is cancelled, so a large body costs no
 * read or screening time past the cap; `text()` is used only for a response without a stream (then the cap counts
 * characters).
 */
export async function readTokenErrorBody(response: Response, maxBytes = TOKEN_ERROR_BODY_READ_LIMIT): Promise<string | undefined> {
  return (await readCappedTokenErrorBody(response, maxBytes))?.text;
}

/**
 * {@link readTokenErrorBody}'s read, with `capped` true when the read reached `maxBytes` (the body may go on past it,
 * so the text can end inside a value). Undefined when the body cannot be read. A response without a readable stream is read whole, passed through `maskWhole`, and only then cut (core's twin).
 */
async function readCappedTokenErrorBody(
  response: Response,
  maxBytes: number, maskWhole: (text: string) => string = (text) => text // FOUR-SITES-2: a body read whole is masked whole before the cut at :53
): Promise<{ readonly text: string; readonly capped: boolean } | undefined> {
  try {
    const stream = response.body;
    if (stream === null || stream === undefined || typeof stream.getReader !== "function") {
      const whole = maskWhole(await response.text()); // normalised and masked whole for registered values (screenedTokenErrorText, :379) before the read cap cut
      return { text: whole.slice(0, maxBytes), capped: whole.length > maxBytes };
    }
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let read = 0;
    try {
      while (read < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value.byteLength > maxBytes - read ? value.subarray(0, maxBytes - read) : value;
        read += chunk.byteLength;
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.cancel().catch(() => undefined);
    }
    // A streamed read can settle within the same event-loop turn as a concurrent request's success path (its JSON
    // parse and store write), and `text()` did not. The MCP refresh bridge (chat/mcp-bridge.ts refreshBoundMcpBearer)
    // reads the store after a lost refresh race, so the failure waits for the next turn: a winning refresh whose
    // answer arrived in the same turn has stored its token by then (mcp-oauth-refresh-bridge.test.ts "two clients ...").
    await nextTurn();
    return { text, capped: read >= maxBytes };
  } catch {
    return undefined;
  }
}

/** Whitespace and the structural characters that end a token run (see {@link withoutTrailingToken}). */
const TOKEN_RUN_END = /[\s"'`,;&<>{}[\]()|]/u;

/**
 * `text` without its trailing token run: the maximal run at its end of characters that are not whitespace and not one
 * of " ' ` , ; & < > { } [ ] ( ) | (letters, digits, % \ / + = : . _ - ~ and non-ASCII characters are token characters).
 * Applied where the text was cut (the read cap, the display cut): a value cut there leaves only its start, which no
 * full-value match can find, so the whole run goes.
 */
function withoutTrailingToken(text: string): string {
  let end = text.length;
  while (end > 0 && !TOKEN_RUN_END.test(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

/**
 * An escape left unfinished at the end of a cut text: a percent escape (`%`, `%X`), an HTML numeric or named reference
 * without its end (`&`, `&#`, `&#5`, `&#x2`, `&am`), a JSON escape (`\`, `\u`, `\u00`) or an ANSI escape (ESC, a CSI
 * such as `ESC [ 0`, an OSC without its terminator).
 */
const TRAILING_PARTIAL_ESCAPE = /(?:%[0-9A-Fa-f]?|&(?:#[Xx]?[0-9A-Fa-f]*|[A-Za-z]{0,32})|\\(?:u[0-9A-Fa-f]{0,3})?|\u001b(?:\[[0-?]*[ -/]*|\][^\u0007\u001b]*)?)$/u;

/**
 * `text` without a trailing partial escape ({@link TRAILING_PARTIAL_ESCAPE}). A cut inside an escape leaves a text that
 * ends in `&` or `[` (they end a token run), and no decoded copy of it ends with what the escapes before the cut spell,
 * so the partial escape goes before the value-prefix check ({@link endsWithValuePrefix}).
 */
function withoutTrailingPartialEscape(text: string): string {
  return text.replace(TRAILING_PARTIAL_ESCAPE, "");
}

/** `text`, cut at the read cap or the display cut, without its trailing token run and then a trailing partial escape. */
function withoutCutTail(text: string): string {
  return withoutTrailingPartialEscape(withoutTrailingToken(text));
}

/** Characters of a value's start that withhold a cut text ending with them ({@link endsWithValuePrefix}); display-cut.ts's. */
const VALUE_PREFIX_MIN = DISPLAY_CUT_PREFIX_MIN;

/**
 * True when a decoded copy ({@link decodedViews}) of the tail of `text`, a text that was cut (at the read cap or the
 * display cut), with a trailing partial escape dropped ({@link withoutTrailingPartialEscape}), ends with the start
 * ({@link VALUE_PREFIX_MIN} or more characters) of a `secretValues` entry or of its percent or form spelling, in any
 * letter case. Dropping the trailing token run is not enough for a value that holds a run-ending character (a space,
 * a quote, a bracket): its start up to that character would remain.
 */
function endsWithValuePrefix(text: string, secretValues: readonly (string | undefined)[]): boolean {
  const values = [...new Set(secretValues.filter((value): value is string => typeof value === "string" && value.length > 0))];
  if (values.length === 0) return false;
  const longest = Math.max(...values.map((value) => value.length));
  // A decoded copy can end in partial escapes that layers revealed (a JSON-escaped `ESC [`, a `\` after a `&`): they are
  // dropped one by one (at most DECODE_ROUNDS), and each copy is also kept with its controls and ANSI escapes stripped.
  const views = decodedViews(text.slice(-(64 * longest + 64))).flatMap((view) => {
    const copies = [view];
    let current = view;
    for (let round = 0; round < DECODE_ROUNDS; round += 1) {
      const trimmed = withoutTrailingPartialEscape(current);
      if (trimmed === current) break;
      copies.push(trimmed, controlsStripped(trimmed).normalize("NFC").toLowerCase());
      current = trimmed;
    }
    return copies;
  });
  for (const value of values) {
    let percent = value;
    try { percent = encodeURIComponent(value); } catch { /* a lone surrogate has no percent spelling */ }
    for (const spelling of [value, percent, formSpelling(value)]) {
      const folded = spelling.normalize("NFC").toLowerCase();
      for (let length = folded.length - 1; length >= VALUE_PREFIX_MIN; length -= 1) {
        const start = folded.slice(0, length);
        if (views.some((view) => view.endsWith(start))) return true;
      }
    }
  }
  return false;
}

/** The form-encoded spelling of `value` (`application/x-www-form-urlencoded`, as a token request body carries it). */
function formSpelling(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

/**
 * `text` with every spelling of each `secretValues` entry masked, then every secret shape masked. Returns
 * {@link TOKEN_ERROR_BODY_WITHHELD} when a value (or its percent or form spelling) is still present in any letter case.
 * Presence is checked in every decoded copy {@link decodedViews} gives (layered percent, JSON and HTML escapes,
 * controls and format characters stripped); a base64-wrapped or partial echo of a value is not found.
 */
export function screenTokenErrorBody(text: string, secretValues: readonly (string | undefined)[]): string {
  const values = [...new Set(secretValues.filter((value): value is string => typeof value === "string" && value.length > 0))]
    .sort((a, b) => b.length - a.length);
  let out = text;
  try {
    for (const value of values) {
      if (value.length < 8) continue;
      // Every spelling of a value of 8+ characters is 8+ characters (escaping only lengthens it).
      out = maskKnownSecretSpellings(out, secretValueSpellingsWithPercentForm(value, formSpelling(value)));
      // JSON with "/" escaped as "\/" (PHP's json_encode default).
      if (value.includes("/")) out = maskKnownSecretSpellings(out, secretValueSpellingsOf(value.replaceAll("/", "\\/")));
    }
    const containsSecretInViews = (candidate: string): boolean => {
      const views = decodedViews(candidate);
      for (const value of values) {
        let percent = value;
        try { percent = encodeURIComponent(value); } catch { /* a lone surrogate has no percent spelling */ }
        for (const spelling of [value, percent, formSpelling(value)]) {
          const folded = spelling.normalize("NFC").toLowerCase(), bare = [controlsStripped(folded), normalisedForDisplay(folded, { keepTab: true, keepNewline: true })].filter((form) => form.length > 0 && form !== folded); // r8 P2-4: the value as the normalised body and the stripped views hold it (core's twin)
          if (views.some((view) => view.includes(folded) || bare.some((form) => view.includes(form)))) return true;
        }
      }
      return false;
    };
    // Withhold before generic shape redaction can partially replace a prefix of an encoded echo and hide it from decodedViews.
    if (containsSecretInViews(out)) return TOKEN_ERROR_BODY_WITHHELD;
    out = redactSecretsInText(out, { values });
    if (containsSecretInViews(out)) return TOKEN_ERROR_BODY_WITHHELD;
  } catch {
    return TOKEN_ERROR_BODY_WITHHELD;
  }
  return out;
}

/**
 * Percent escapes decoded escape by escape: each run of `%XX` escapes is read as UTF-8 bytes, every valid UTF-8
 * sequence is decoded, and an escape whose byte starts no valid sequence is kept as written, so one invalid byte does
 * not keep the rest of its run encoded.
 */
function percentDecoded(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/giu, (run) => {
    const bytes: number[] = [];
    for (let index = 0; index < run.length; index += 3) bytes.push(Number.parseInt(run.slice(index + 1, index + 3), 16));
    let out = "";
    for (let index = 0; index < bytes.length;) {
      const length = utf8SequenceLength(bytes, index);
      if (length === 0) {
        out += run.slice(index * 3, index * 3 + 3);
        index += 1;
        continue;
      }
      let point = length === 1 ? bytes[index]! : bytes[index]! & (0xff >> (length + 1));
      for (let next = 1; next < length; next += 1) point = (point << 6) | (bytes[index + next]! & 0x3f);
      out += String.fromCodePoint(point);
      index += length;
    }
    return out;
  });
}

/** Bytes in the well-formed UTF-8 sequence at `bytes[index]` (RFC 3629: no overlong forms, no surrogates), or 0. */
function utf8SequenceLength(bytes: readonly number[], index: number): number {
  const lead = bytes[index]!;
  if (lead < 0x80) return 1;
  const length = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
  if (length === 0 || index + length > bytes.length) return 0;
  const second = bytes[index + 1]!;
  const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
  const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
  if (second < low || second > high) return 0;
  for (let next = 2; next < length; next += 1) {
    const byte = bytes[index + next]!;
    if (byte < 0x80 || byte > 0xbf) return 0;
  }
  return length;
}

/**
 * HTML5 named character references whose character is ASCII printable (case variants HTML defines included), plus
 * `&Tab;`, `&NewLine;` and `&nbsp;`.
 */
const HTML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  Tab: "\t", NewLine: "\n", nbsp: "\u00a0", NonBreakingSpace: "\u00a0",
  excl: "!", quot: "\"", QUOT: "\"", num: "#", dollar: "$", percnt: "%", amp: "&", AMP: "&", apos: "'",
  lpar: "(", rpar: ")", ast: "*", midast: "*", plus: "+", comma: ",", period: ".", sol: "/",
  colon: ":", semi: ";", lt: "<", LT: "<", equals: "=", gt: ">", GT: ">", quest: "?", commat: "@",
  lsqb: "[", lbrack: "[", bsol: "\\", rsqb: "]", rbrack: "]", Hat: "^", lowbar: "_", UnderBar: "_",
  grave: "`", DiacriticalGrave: "`", lcub: "{", lbrace: "{", verbar: "|", vert: "|", VerticalLine: "|",
  rcub: "}", rbrace: "}", fjlig: "fj"
};

/** Named references HTML also reads without the trailing `;`. */
const HTML_LEGACY_ENTITIES = new Set(["amp", "AMP", "quot", "QUOT", "lt", "LT", "gt", "GT", "nbsp"]);

/** The characters of the JSON short escapes `\"`, `\\` and `\/`. */
const JSON_QUOTING_ESCAPES: ReadonlyMap<string, string> = new Map([["\"", "\""], ["\\", "\\"], ["/", "/"]]);

/** The characters of all the JSON short escapes. */
const JSON_SHORT_ESCAPES: ReadonlyMap<string, string> = new Map([
  ...JSON_QUOTING_ESCAPES, ["b", "\b"], ["f", "\f"], ["n", "\n"], ["r", "\r"], ["t", "\t"]
]);

/** A JSON escape: `\uXXXX` or a short escape. */
const JSON_ESCAPE = /\\(?:u([0-9A-Fa-f]{4})|(["\\/bfnrt]))/gu;

/**
 * JSON escapes undone in one left-to-right pass (Go and PHP encoders): `\uXXXX` and the short escapes `\"`, `\\`,
 * `\/`, `\b`, `\f`, `\n`, `\r` and `\t`. In one pass an escaped backslash is read once, so a doubly escaped `\\u002b`
 * gives `\u002b`, which the next round gives as `+`.
 */
function jsonUnescaped(text: string): string {
  return jsonEscapesUndone(text, JSON_SHORT_ESCAPES);
}

/**
 * {@link jsonUnescaped} with `\b`, `\f`, `\n`, `\r` and `\t` kept as written: a value that holds a backslash before
 * one of those letters, echoed with only HTML escapes, stays whole in the copies this gives.
 */
function jsonUnescapedKeepingControlEscapes(text: string): string {
  return jsonEscapesUndone(text, JSON_QUOTING_ESCAPES);
}

/** `text` with each JSON escape ({@link JSON_ESCAPE}) undone, left to right: `\uXXXX`, and the short escapes in `shortEscapes`. */
function jsonEscapesUndone(text: string, shortEscapes: ReadonlyMap<string, string>): string {
  return text.replace(JSON_ESCAPE, (whole, hex: string | undefined, short: string | undefined) =>
    hex !== undefined ? String.fromCharCode(Number.parseInt(hex, 16)) : shortEscapes.get(short ?? "") ?? whole);
}

/** HTML numeric references and the named references in {@link HTML_NAMED_ENTITIES} undone. */
function htmlUnescaped(text: string): string {
  return text
    .replace(/&#x0*([0-9a-f]{1,6});?/giu, (whole, hex: string) => codePoint(Number.parseInt(hex, 16), whole))
    .replace(/&#0*([0-9]{1,7});?/gu, (whole, dec: string) => codePoint(Number.parseInt(dec, 10), whole))
    .replace(/&([A-Za-z]{2,16})(;?)/gu, (whole, name: string, semi: string) =>
      Object.hasOwn(HTML_NAMED_ENTITIES, name) && (semi === ";" || HTML_LEGACY_ENTITIES.has(name)) ? HTML_NAMED_ENTITIES[name]! : whole);
}

/** ANSI escape sequences (CSI such as SGR `ESC [ 0 m`, OSC, and two-character escapes): a terminal shows none of them. */
const ANSI_ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/gu;

/**
 * `text` without what a terminal or page shows as nothing: ANSI escape sequences, control characters (`\p{Cc}`: C0,
 * DEL and C1), format characters (`\p{Cf}`, zero-width ones included) and the other default-ignorable code points
 * (combining grapheme joiner, variation selectors, Hangul fillers).
 */
function controlsStripped(text: string): string {
  return text.replace(ANSI_ESCAPE, "").replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");
}

/** `+` read as a space (`application/x-www-form-urlencoded`). */
function plusAsSpace(text: string): string {
  return text.replaceAll("+", " ");
}

/**
 * The decode chains {@link decodedViews} runs. Each chain is applied round after round until a round changes nothing
 * (at most {@link DECODE_ROUNDS} rounds), so an escape that one layer reveals is undone by the next round.
 */
const DECODE_CHAINS: readonly (readonly ((text: string) => string)[])[] = [
  [jsonUnescaped, htmlUnescaped, percentDecoded],
  [jsonUnescaped, htmlUnescaped, plusAsSpace, percentDecoded],
  [controlsStripped, jsonUnescaped, htmlUnescaped, percentDecoded],
  [controlsStripped, jsonUnescaped, htmlUnescaped, plusAsSpace, percentDecoded],
  [percentDecoded],
  [plusAsSpace, percentDecoded],
  [jsonUnescaped, htmlUnescaped],
  [jsonUnescapedKeepingControlEscapes, htmlUnescaped, percentDecoded],
  [jsonUnescapedKeepingControlEscapes, htmlUnescaped, plusAsSpace, percentDecoded],
  [controlsStripped, jsonUnescapedKeepingControlEscapes, htmlUnescaped, percentDecoded],
  [controlsStripped, jsonUnescapedKeepingControlEscapes, htmlUnescaped, plusAsSpace, percentDecoded],
  [jsonUnescapedKeepingControlEscapes, htmlUnescaped]
];

/** Rounds of each decode chain, a bound on the escape layers undone. */
const DECODE_ROUNDS = 8;

/**
 * Lower-cased, NFC-normalized copies of `text` with the escapes a server may apply to an echoed value undone: JSON
 * `\uXXXX` and the short escapes in one pass, with and without the control escapes (`\n` and the like) undone (Go and
 * PHP encoders); HTML numeric and named references; percent escapes (escape by escape, strict RFC 3986 or not), with
 * and without `+` read as a space. Each chain in {@link DECODE_CHAINS} is iterated until a round changes nothing (at most
 * {@link DECODE_ROUNDS} rounds) and every round's result is a copy, so layered
 * encodings and escapes revealed by another layer are undone; each copy is also kept with control, format and other
 * default-ignorable characters and ANSI escapes stripped (NUL, zero-width and UTF-16 interleaving). At most
 * 2 x (1 + 12 x 8) copies, none longer than `text`. A request value found in any copy withholds the body.
 */
function decodedViews(text: string): string[] {
  const views = new Set<string>([text]);
  for (const chain of DECODE_CHAINS) {
    let current = text;
    for (let round = 0; round < DECODE_ROUNDS; round += 1) {
      let next = current;
      for (const step of chain) next = step(next);
      if (next === current) break;
      views.add(next);
      current = next;
    }
  }
  for (const view of [...views]) views.add(controlsStripped(view));
  return [...views].map((view) => view.normalize("NFC").toLowerCase());
}

/** The character for an HTML numeric reference, or the reference as written when it names no code point. */
function codePoint(value: number, whole: string): string {
  return value <= 0x10ffff ? String.fromCodePoint(value) : whole;
}

/**
 * `response`'s error body, capped, masked WHOLE for registered values on every path, screened for `secretValues` and
 * secret shapes, then cut to `max` by `displayText`. Where the read reached the cap, and where the cut happens, the
 * trailing token run and partial escape are dropped ({@link withoutCutTail}), and a text whose cut tail still ends with
 * the start of a value (one that holds a run-ending character) is withheld ({@link endsWithValuePrefix}), so a value
 * cut at either place shows no part of itself. A body that cannot be read gives {@link TOKEN_ERROR_BODY_UNREADABLE}.
 */
export async function screenedTokenErrorText(response: Response, secretValues: readonly (string | undefined)[], max: number): Promise<string> {
  const read = await readCappedTokenErrorBody(response, TOKEN_ERROR_BODY_READ_LIMIT, (whole) => displayText(whole, { keepTab: true, keepNewline: true })); // a body read whole: masked whole before the cap (:52)
  if (read === undefined) return TOKEN_ERROR_BODY_UNREADABLE;
  const body = displayText(read.text, { keepTab: true, keepNewline: true, keepPartialEscape: read.capped }); // NORMALISED, then masked whole (also across kept tabs and newlines) before the mask below and any cut (r5 R1/R2)
  const text = read.capped ? cappedRegisteredMasked(body) : maskForDisplay(body); // token-error-body.ts:381: masked whole before any cut (:94, :386)
  if (read.capped && endsWithValuePrefix(text, secretValues)) return TOKEN_ERROR_BODY_WITHHELD;
  const screened = screenTokenErrorBody(text, secretValues);
  // token-error-body.ts:385: masked at :381; :386's displayText masks whole again before its cut, then the tail goes.
  if (screened.length <= max) return screened;
  const cut = withoutCutTail(displayText(screened, { max, keepTab: true, keepNewline: true, keepPartialEscape: read.capped }));
  return endsWithValuePrefix(cut, secretValues) ? TOKEN_ERROR_BODY_WITHHELD : cut;
}

/**
 * A body read up to the cap ({@link TOKEN_ERROR_BODY_READ_LIMIT}; token-error-body.ts:53 and :63), so it can end inside
 * a value whose tail was never read: registered values
 * (credential-named environment values, saved keys; display-cut.ts maskForDisplay) masked in the WHOLE read text FIRST,
 * then the trailing token run and partial escape dropped ({@link withoutCutTail}), then a trailing start of a registered
 * value of DISPLAY_CUT_PREFIX_MIN or more characters (one that holds a run-ending character keeps its start up to it)
 * dropped (display-cut.ts displayText with endWasCut), and the cut tail tidied again where that dropped something.
 */
function cappedRegisteredMasked(text: string): string {
  const tail = withoutCutTail(maskForDisplay(text));
  const kept = displayText(tail, { keepTab: true, keepNewline: true, endWasCut: true, keepPartialEscape: true }); // the trailing registered start dropped, kept tabs and newlines inside it ignored (r5)
  return kept === tail ? tail : withoutCutTail(kept);
}

/**
 * The parsed JSON of a 2xx token (or listing) response. A body that does not parse throws `fail()`, whose message is
 * set by the caller: the parser's message can quote body characters, so neither it nor the body is kept (no cause).
 */
export async function tokenResponseJson(
  response: Response,
  fail: () => Error = () => new Error("token endpoint returned a response that is not JSON")
): Promise<unknown> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw fail();
  }
  return parsed;
}
