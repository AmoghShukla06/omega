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
 * prefix (`Result: {...}`, `Error: upstream 400 for {...}`). JSON that parses but cannot be walked (nesting deep
 * enough to exhaust the stack) is withheld whole, never returned as it was. Everything else — text that is not JSON,
 * JSON with no secret-named key, or a document over the size cap — is returned byte-identical. No pattern grammar.
 */

import { splitLiteral } from "./own-fields.js";
import { redactSecretsInJsonValue } from "./secret-redaction.js";
import type { JsonValue } from "./types.js";

/** The largest text parsed as JSON: a larger document is left to the free-text rules (parsing stays cheap). */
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

/** The redacted serialization of `parsed`, undefined when nothing was masked, the marker when it cannot be walked. */
function redactParsed(parsed: JsonValue, indent: boolean): string | undefined {
  try {
    const redacted = redactSecretsInJsonValue(parsed, { scanValues: false });
    if (JSON.stringify(redacted) === JSON.stringify(parsed)) return undefined;
    return JSON.stringify(redacted, null, indent && !nestsDeeperThan(redacted, MAX_INDENTED_DEPTH) ? 2 : undefined);
  } catch {
    return UNWALKABLE_JSON_MARKER;
  }
}

/**
 * `text` with every string under a secret-named key masked in the JSON it holds (see the module comment); otherwise
 * `text` unchanged. Call it on the free-text redactor's OUTPUT.
 */
export function redactSecretsInJsonText(text: string): string {
  if (text.length === 0 || text.length > JSON_TEXT_REDACTION_MAX_CHARS) return text;
  const trimmed = text.trim();
  if (trimmed[0] === "{" || trimmed[0] === "[") {
    const parsed = parseJson(trimmed);
    if (parsed === UNWALKABLE_JSON_MARKER) return parsed;
    if (parsed !== undefined) return redactParsed(parsed, text.includes("\n")) ?? text;
  }
  if (!text.includes("{") && !text.includes("[")) return text;
  let changed = false;
  const lines = splitLiteral(text, "\n").map((line) => {
    for (const start of [line.indexOf("{"), line.indexOf("[")].filter((at) => at !== -1 && at <= MAX_LINE_PREFIX_CHARS).sort((a, b) => a - b)) {
      const json = line.slice(start).trimEnd();
      const parsed = parseJson(json);
      if (parsed === undefined) continue;
      const redacted = parsed === UNWALKABLE_JSON_MARKER ? parsed : redactParsed(parsed, false);
      if (redacted === undefined) return line;
      changed = true;
      return `${line.slice(0, start)}${redacted}${line.slice(start + json.length)}`;
    }
    return line;
  });
  return changed ? lines.join("\n") : text;
}
