/**
 * JSON carried as TEXT, redacted by key.
 *
 * A tool result or an error message is often a JSON document sent as a string. The free-text redactor cannot see its
 * keys, so `{"password": "correct horse battery staple"}` went out whole. Callers run this step LAST, on the free-text
 * redactor's output: JSON in the text then gets the same key-based rule structured content already gets
 * ({@link redactSecretsInJsonValue}: every string under a secret-named key is masked, at any depth, and
 * `secretRef`-style reference names stay readable), and is re-serialized ONLY when a key matched. Running last, it
 * can only add masking: the free-text rules (and the exact-value pass) have already read the text exactly as the
 * caller gave it, JSON escapes included, and re-serializing keeps their markers.
 *
 * The JSON is the whole text, or, line by line, a line that is a JSON document (NDJSON) or ends in one after a short
 * prefix (`Result: {...}`, `Error: upstream 400 for {...}`), and a string in it that holds JSON is read the same way.
 * JSON that parses but cannot be walked (nesting deep enough to exhaust the stack) is withheld whole, never returned as
 * it was. JSON that does not parse where it stands (cut short, printed over several lines after a prefix, followed by
 * words, or over the size cap) is read member by member ({@link maskSecretMembers}). Text with no secret-named member is
 * returned byte-identical.
 */

import { regExpExec, regExpMatchAll, regExpReplace, splitLiteral } from "./own-fields.js";
import { isReadableUnderSecret, isSensitiveSecretFieldName, isTokenCountFieldName, redactSecretsInJsonValue, redactSecretsInText, REDACTED_PLACEHOLDER, type SecretTextRedactionOptions } from "./secret-redaction.js";
import type { JsonValue } from "./types.js";

/** The largest text parsed as JSON: a larger document is read member by member (parsing stays cheap). */
export const JSON_TEXT_REDACTION_MAX_CHARS = 262_144;

/** What a JSON document that parses but cannot be walked is replaced with. */
export const UNWALKABLE_JSON_MARKER = "[redacted deeply nested JSON]";

/** Nesting deeper than this is re-serialized compactly: indentation would grow with the square of the depth. */
const MAX_INDENTED_DEPTH = 32;

/** How far into a line its JSON may start: `Result: `, `Error: upstream 400 for `. */
const MAX_LINE_PREFIX_CHARS = 64;

/** Whether a parsed value nests deeper than `limit` (iterative, stops early). */
function nestsDeeperThan(value: JsonValue, limit: number): boolean {
  const stack: { value: JsonValue; depth: number }[] = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const { value: item, depth } = stack.pop()!;
    if (item === null || typeof item !== "object") continue;
    if (depth >= limit) return true;
    for (const child of Array.isArray(item) ? item : Object.values(item)) stack.push({ value: child as JsonValue, depth: depth + 1 });
  }
  return false;
}

/** `json` parsed, undefined when it is not a JSON object or array, the marker when it is too deep to parse. */
function parseJson(json: string): JsonValue | undefined {
  try {
    const parsed = JSON.parse(json) as JsonValue;
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch (error) {
    return error instanceof RangeError ? UNWALKABLE_JSON_MARKER : undefined;
  }
}

/** The redacted serialization of `parsed`, which `written` holds: undefined when nothing was masked, the marker when it cannot be walked. */
function redactParsed(parsed: JsonValue, indent: boolean, written: string): string | undefined {
  try {
    const redacted = redactJsonInStrings(redactSecretsInJsonValue(parsed, { scanValues: false }));
    if (JSON.stringify(redacted) === JSON.stringify(parsed)) return undefined;
    return spelledAs(written, JSON.stringify(redacted, null, indent && !nestsDeeperThan(redacted, MAX_INDENTED_DEPTH) ? 2 : undefined));
  } catch {
    return UNWALKABLE_JSON_MARKER;
  }
}

/** `value` with the JSON held in each of its strings redacted too (a request body inside an error document). */
function redactJsonInStrings(value: JsonValue): JsonValue {
  if (typeof value === "string") return redactSecretsInJsonText(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(redactJsonInStrings);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactJsonInStrings(item as JsonValue)]));
}

/** A quoted member name and its colon (`"name":`); the quotes are escaped when the JSON is held in a JSON string (`\"name\":`). */
const MEMBER_NAME = /(?<!\\)(\\{0,7})"([^"\\]{1,128})\1"\s{0,64}:\s{0,64}/g;
/** A number where a member's value starts. */
const MEMBER_NUMBER = /-?\d[\d.eE+-]*/y;

/**
 * Where a JSON string whose content starts at `from` ends: before its closing quote, a line end or the end of the text.
 * A quote closes it when no more than `escapes` of the backslashes before it are left once escaped backslashes are paired.
 */
function stringEnd(text: string, from: number, escapes: number): number {
  let backslashes = 0;
  for (let at = from; at < text.length; at += 1) {
    const left = backslashes % (2 * (escapes + 1));
    if (text[at] === "\n") return at;
    if (text[at] === "\"" && left <= escapes) return at - left;
    backslashes = text[at] === "\\" ? backslashes + 1 : 0;
  }
  return text.length;
}

/**
 * `text` with the value of every secret-named member masked, for JSON that does not parse where it stands. The value is a
 * string, a number, or a list or object, below which every string but a member name or a descriptive value is masked.
 * It needs no whole document and reads each character a bounded number of times.
 */
function maskSecretMembers(text: string): string {
  let out = "";
  let kept = 0;
  const mask = (from: number, to: number, marker: string): void => {
    if (to === from || text.slice(from, to) === REDACTED_PLACEHOLDER) return;
    out += text.slice(kept, from) + marker;
    kept = to;
  };
  MEMBER_NAME.lastIndex = 0;
  for (let member = regExpExec(MEMBER_NAME, text); member !== null; member = regExpExec(MEMBER_NAME, text)) {
    const [whole, escapes, secretName] = member as unknown as readonly [string, string, string];
    if (!isSensitiveSecretFieldName(secretName) || isConditionInCode(text, member.index, whole)) continue;
    const quote = `${escapes}"`;
    let at = member.index + whole.length;
    let depth = 0;
    let name: string | undefined; // the member being read below the secret name
    do {
      const char = text[at];
      if (text.startsWith(quote, at)) {
        const start = at + quote.length;
        const end = stringEnd(text, start, escapes.length);
        at = text.startsWith(quote, end) ? end + quote.length : end;
        let next = at;
        while (depth > 0 && (text[next] === " " || text[next] === "\t")) next += 1;
        if (depth > 0 && text[next] === ":") name = text.slice(start, end);
        else if (!isReadableUnderSecret(name)) mask(start, end, REDACTED_PLACEHOLDER);
      } else if (char === "\"") {
        break; // the string that holds this JSON ends here
      } else if (depth === 0 && char !== "[" && char !== "{") {
        MEMBER_NUMBER.lastIndex = at;
        const number = isTokenCountFieldName(secretName) ? null : regExpExec(MEMBER_NUMBER, text);
        if (number !== null) mask(at, at += number[0].length, `${quote}${REDACTED_PLACEHOLDER}${quote}`);
      } else {
        if (char === "[" || char === "{") depth += 1;
        else if (char === "]" || char === "}") depth -= 1;
        if (char === "[" || char === "{" || char === "]" || char === "}" || char === ",") name = undefined;
        at += 1;
      }
    } while (depth > 0 && at < text.length);
    MEMBER_NAME.lastIndex = at;
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/**
 * `text` with every string under a secret-named key masked in the JSON it holds (see the module comment); otherwise
 * `text` unchanged. Call it on the free-text redactor's OUTPUT.
 */
export function redactSecretsInJsonText(text: string): string {
  if (!text.includes("\"") && !text.includes("[") && !text.includes("{")) return text;
  if (text.length > JSON_TEXT_REDACTION_MAX_CHARS) return maskSecretMembers(text);
  const trimmed = text.trim();
  if (trimmed[0] === "{" || trimmed[0] === "[") {
    const parsed = parseJson(trimmed);
    if (parsed === UNWALKABLE_JSON_MARKER) return parsed;
    if (parsed !== undefined) return redactParsed(parsed, text.includes("\n"), trimmed) ?? text;
  }
  const out: string[] = [];
  let rest: string[] = []; // the lines since the last one that holds a whole JSON document
  const readRest = (): void => { if (rest.length > 0) out.push(maskSecretMembers(rest.join("\n"))); rest = []; };
  for (const line of splitLiteral(text, "\n")) {
    const redacted = redactJsonLine(line);
    if (redacted === undefined) { rest.push(line); continue; }
    readRest();
    out.push(redacted);
  }
  readRest();
  return out.join("\n");
}

/** `line` with the JSON document it is, or ends in after a short prefix, redacted; undefined when it holds none. */
function redactJsonLine(line: string): string | undefined {
  for (const start of [line.indexOf("{"), line.indexOf("[")].filter((at) => at !== -1 && at <= MAX_LINE_PREFIX_CHARS).sort((a, b) => a - b)) {
    const json = line.slice(start).trimEnd();
    const parsed = parseJson(json);
    if (parsed === undefined) continue;
    const redacted = parsed === UNWALKABLE_JSON_MARKER ? parsed : redactParsed(parsed, false, json);
    return redacted === undefined ? line : `${line.slice(0, start)}${redacted}${line.slice(start + json.length)}`;
  }
  return undefined;
}

/**
 * Free text as every text egress masks it: every free-text rule ({@link redactSecretsInText}), on the text exactly as
 * given, then the JSON the result holds, by key ({@link redactSecretsInJsonText}). No free-text rule takes the quote that
 * closes a JSON string, so JSON in the text still parses for the key pass.
 */
export function redactSecretsInTextAndJson(text: string, options: SecretTextRedactionOptions = {}): string {
  return redactSecretsInJsonText(redactSecretsInText(text, options));
}

/** Whether `"name" : ` at `at` is the first of the two values of a condition in code (`ok ? "pass" : "fail"`), not a member. */
function isConditionInCode(text: string, at: number, written: string): boolean {
  return isSpace(written[written.lastIndexOf("\"") + 1]) && text.slice(Math.max(0, at - 8), at).trimEnd().endsWith("?");
}

function isSpace(char: string | undefined): boolean {
  return char === " " || char === "\n" || char === "\t" || char === "\r";
}
/** The marks a JSON writer may spell as an escape (Go writes `&` as `\u0026`), by their code. */
const SPELLED_MARK = /(?<!\\)(?:\\\\)*(\\u00(22|26|27|3c|3e))/gi;
const MARKS: ReadonlyMap<string, string> = new Map([["22", "\\\""], ["26", "&"], ["27", "'"], ["3c", "<"], ["3e", ">"]]);
/** An escape in a JSON string, or a mark that may be spelled as one. */
const ESCAPE_OR_MARK = /\\.|[&'<>]/g;
/**
 * `json` with each mark that `written` spells as an escape spelled that way: a rule that reads the text next ends a value at
 * the same place as in `written` (`&` ends one, `\u0026` does not).
 */
function spelledAs(written: string, json: string): string {
  if (!written.includes("\\u00")) return json;
  const spelled = new Map(regExpMatchAll(written, SPELLED_MARK).map(({ 1: escape, 2: code }) => [MARKS.get(code!.toLowerCase())!, escape!]));
  return spelled.size === 0 ? json : regExpReplace(json, ESCAPE_OR_MARK, (mark: string) => spelled.get(mark) ?? mark);
}
