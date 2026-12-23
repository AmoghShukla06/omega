import { releasedWorktreeContinuation } from "../background-continue-presentation.js";
/**
 * toolCardBody — what a tool card SHOWS as its body.
 *
 * A tool result reaches the TUI as `previewToolOutput(result)`: a plain string when the tool returned
 * text, otherwise `JSON.stringify(content, null, 2)` — the raw internal envelope. Printing that envelope
 * put things like `"evidence": { "contentPreview": …, "contentBytes": 37, "lineNumbers": { … } }` on the
 * user's screen for a one-line file read. No polished agent CLI shows its own wire format; the reader
 * wants the file text, the stdout, or a count.
 *
 * This module decides the body from the SAME string the card already has, so nothing new has to be
 * threaded through the controller:
 *
 *   - not JSON            → unchanged (stdout, prose, a diff the card already handled)
 *   - JSON string/array   → the string / the entries, one per line
 *   - JSON object         → the dominant text field (stdout+stderr, content, text, …), else the first
 *                           list field, else the caller's short `summary` (never the envelope) —
 *                           but ONLY when the object carries an Omega envelope marker (evidence /
 *                           receipt / protocol / …). A markerless, unrecognizable object is a JSON
 *                           DOCUMENT the tool was asked to print, not wire format, and stays verbatim.
 *
 * `/verbose` is deliberately exempt: the raw receipt stays one keystroke away, so this hides noise
 * without destroying evidence. Pure and total — any parse/shape surprise falls back to the raw text.
 */

import type { JsonObject } from "@omega/core";
import { statusToolCardDetail } from "../status-tool-card-summary.js";

/** Object fields whose value, when a non-empty string, IS the thing the user asked to see. */
const TEXT_FIELDS = ["stdout", "output", "text", "content", "body", "diff", "stderr"] as const;

/** Object fields whose array value is the natural body (a listing, matches, paths…). */
const LIST_FIELDS = ["entries", "paths", "files", "lines", "results", "items", "matches", "rows"] as const;

/** Fields that are internal provenance, never the body of a card. */
const ENVELOPE_FIELDS = new Set(["evidence", "receipt", "meta", "metadata", "provenance"]);

/**
 * Fields that mark a JSON object as Omega's own wire envelope / a machine receipt rather than a
 * document the tool was asked to print. Only marker-bearing objects may have their body SUBSTITUTED
 * (summary / scalars / outline) when nothing extractable is found — anything else is content.
 */
const ENVELOPE_MARKER_FIELDS = new Set([...ENVELOPE_FIELDS, "protocol"]);

export interface ToolCardBody {
  /** The body text to render (may be empty — the card then shows only its header). */
  readonly text: string;
  /** True when the raw envelope was replaced, so the card can hint that `/verbose` has the receipt. */
  readonly condensed: boolean;
}

/**
 * True when `raw` is Omega's own wire receipt (evidence / protocol / a shell `timedOut`+stdout
 * envelope), not a JSON document the tool was asked to print. Used by the card so a controller that
 * set `raw` but still dumped the envelope as `output` gets condensed — without eating `cat package.json`.
 */
export function isOmegaWireEnvelope(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!isObj(parsed)) {
    return false;
  }
  if (Object.keys(parsed).some((key) => ENVELOPE_MARKER_FIELDS.has(key))) {
    return true;
  }
  return typeof parsed.timedOut === "boolean"
    && ("stdout" in parsed || "stderr" in parsed || "exitCode" in parsed);
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether every number literal in `json` reads back as written. Re-serializing changes a literal that
 * does not: a 20-digit id loses its last digits, `1e400` becomes `null`, `1.50` becomes `1.5`.
 */
function numbersRoundTrip(json: string): boolean {
  let inString = false;
  for (let index = 0; index < json.length; index += 1) {
    const character = json[index]!;
    if (inString) {
      if (character === "\\") index += 1;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === "-" || (character >= "0" && character <= "9")) {
      const literal = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
      literal.lastIndex = index;
      const match = literal.exec(json);
      if (match === null) return false;
      if (String(Number(match[0])) !== match[0]) return false;
      index += match[0].length - 1;
    }
  }
  return true;
}

/** A JSON object or array whose text re-serializes without changing what it says, else `undefined`. */
function parseStructured(text: string): unknown {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === "object" && numbersRoundTrip(text) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pretty-print a complete JSON document or JSON-lines output for the card surface.
 *
 * This is intentionally a render-only transform: transcript entries keep the original `output`, so
 * `/raw` and copy still expose exactly what the tool returned. Only objects and arrays are formatted,
 * and only when every number in them reads back unchanged, so scalar line output (`seq`, `jq .id`)
 * and large ids are shown exactly as the tool printed them. JSON-lines records are separated by a
 * blank line so each object reads as its own block instead of one dense wall.
 */
export function formatToolOutput(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return text;

  const document = parseStructured(trimmed);
  if (document !== undefined) return JSON.stringify(document, null, 2);

  const records = trimmed.split(/\r?\n/u);
  if (records.length < 2 || records.some((record) => record.trim().length === 0)) return text;
  const parsedRecords: unknown[] = [];
  for (const record of records) {
    const parsed = parseStructured(record);
    if (parsed === undefined) return text;
    parsedRecords.push(parsed);
  }
  return parsedRecords.map((record) => JSON.stringify(record, null, 2)).join("\n\n");
}

/** Fields that NAME a row (what/where it is). The first present one heads the line. */
const ROW_LABEL_FIELDS = ["title", "name", "path", "file", "label", "id"] as const;
/** Fields that LOCATE a row inside its label (a line number, a status, a count). */
const ROW_LOCATION_FIELDS = ["line", "lineNumber", "status", "count"] as const;
/**
 * Fields carrying the row's CONTENT. This is the part a reader actually came for — the matched line of a
 * `file_search` hit, the snippet of a search result — and dropping it turns a grep into a list of
 * filenames. Rendered after the label.
 */
const ROW_TEXT_FIELDS = ["text", "snippet", "content", "summary", "message", "description", "preview", "value", "url"] as const;

/** Per-row cap: a row is one readable line, never a paragraph. */
const ROW_MAX_CHARS = 200;

function firstField(row: Record<string, unknown>, fields: readonly string[], exclude?: unknown): string | undefined {
  for (const field of fields) {
    const value = row[field];
    if (value === exclude) { continue; }
    if (typeof value === "string" && value.length > 0) { return value; }
    if (typeof value === "number" || typeof value === "boolean") { return String(value); }
  }
  return undefined;
}

/**
 * One entry of an array as ONE human line: `label:location · content`. An object row never renders as its
 * compact JSON — a 40-result `web_search` receipt otherwise reproduced the very JSON wall this module
 * exists to remove, just with the newlines taken out.
 */
function lineFromEntry(value: unknown): string {
  if (typeof value === "string") { return value; }
  if (typeof value === "number" || typeof value === "boolean") { return String(value); }
  if (!isObj(value)) { return safeCompact(value); }
  const label = firstField(value, ROW_LABEL_FIELDS);
  const location = firstField(value, ROW_LOCATION_FIELDS, label);
  const text = firstField(value, ROW_TEXT_FIELDS, label);
  if (label === undefined && location === undefined && text === undefined) {
    return outlineLines(value).join(" · ");
  }
  const head = label !== undefined && location !== undefined
    ? `${label}:${location}`
    : label ?? location ?? "";
  const rendered = [head, text].filter((part) => part !== undefined && part.length > 0).join(" · ")
    .replace(/\s+/g, " ").trim();
  return rendered.length > ROW_MAX_CHARS ? `${rendered.slice(0, ROW_MAX_CHARS)}…` : rendered;
}

/** Every entry of an array rendered as one line. */
function linesFromArray(values: readonly unknown[]): string {
  return values.map(lineFromEntry).join("\n");
}

function safeCompact(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/**
 * The body for a tool card. `raw` is the card's existing output string; `summary` is the short human
 * result line the controller already computed (`summarizeToolResult`). Never returns raw JSON when the
 * output parsed as an object.
 *
 * One exception, deliberately: an object with NOTHING the reducer recognizes (no dominant text field,
 * no list field) and NO Omega envelope marker is not wire format at all — it is a JSON DOCUMENT the
 * tool was asked to print (a catted `package.json`, a JSON API response arriving as a bare string).
 * Substituting the summary/outline there would eat the exact bytes requested, so it stays verbatim.
 */
export function toolCardBody(raw: string, summary?: string): ToolCardBody {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { text: raw, condensed: false };
  }
  // Only strings that actually LOOK like JSON are parsed — `JSON.parse("42")` succeeding on a stdout
  // that happens to be a bare number must not turn a real output into "42" via a different path.
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) {
    return { text: raw, condensed: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { text: raw, condensed: false };
  }
  if (
    isObj(parsed)
    && extractableText(parsed) === undefined
    && extractableList(parsed) === undefined
    && !Object.keys(parsed).some((key) => ENVELOPE_MARKER_FIELDS.has(key))
  ) {
    return { text: raw, condensed: false };
  }
  return bodyFromValue(parsed, raw, summary);
}

/**
 * THE presenter, on the STRUCTURED VALUE rather than a string. This is what the controller calls, before
 * any cap exists, so no truncation can ever break the reduction the way byte-slicing the pretty JSON did.
 *
 * A status organ (`memory_status`, `society_status`, …) renders its purpose-built board; everything else
 * takes the same dominant-field reduction `toolCardBody` has always applied.
 */
export function toolResultBody(name: string, content: unknown, summary?: string): ToolCardBody {
  const continuationRefusal = releasedWorktreeContinuation(name, content);
  if (continuationRefusal !== undefined) return { text: continuationRefusal, condensed: true };
  if (isObj(content)) {
    const detail = statusToolCardDetail(name, content as JsonObject);
    if (detail !== undefined && detail.length > 0) {
      return { text: detail, condensed: true };
    }
    const toolSearch = name === "tool_search" ? toolSearchCardBody(content) : undefined;
    if (toolSearch !== undefined) return { text: toolSearch, condensed: true };
  }
  if (typeof content === "string") {
    return { text: content, condensed: false };
  }
  // Arrays and objects have their own bounded presentation below; serializing them here would build a
  // second, full-size JSON copy before the preview path can enforce its cap.
  const fallback = typeof content === "object" && content !== null ? "" : safeCompact(content);
  return bodyFromValue(content, fallback, summary);
}

/**
 * The dominant text field(s) joined, when any are present (bodyFromValue step 1). stdout+stderr
 * concatenate so a failing command still shows why. Each part is right-trimmed FIRST: a stdout that
 * already ends in "\n" would otherwise open a blank line before stderr, which reads as a rendering
 * fault on the very card meant to fix one.
 */
function extractableText(parsed: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  for (const field of TEXT_FIELDS) {
    const value = parsed[field];
    if (typeof value === "string" && value.length > 0) {
      const trimmed = value.replace(/\s+$/, "");
      if (trimmed.length > 0) {
        parts.push(trimmed);
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/** The first list-shaped field rendered as one line per entry, when present (bodyFromValue step 2). */
function extractableList(parsed: Record<string, unknown>): string | undefined {
  for (const field of LIST_FIELDS) {
    const value = parsed[field];
    if (Array.isArray(value) && value.length > 0) {
      return linesFromArray(value);
    }
  }
  return undefined;
}

function bodyFromValue(parsed: unknown, raw: string, summary?: string): ToolCardBody {
  if (typeof parsed === "string") {
    return { text: parsed, condensed: true };
  }
  if (Array.isArray(parsed)) {
    return { text: linesFromArray(parsed), condensed: true };
  }
  if (!isObj(parsed)) {
    return { text: raw, condensed: false };
  }

  // 1. The dominant text field(s).
  const text = extractableText(parsed);
  if (text !== undefined) {
    return { text, condensed: true };
  }

  // 2. The first list-shaped field — a listing reads far better than its envelope.
  const list = extractableList(parsed);
  if (list !== undefined) {
    return { text: list, condensed: true };
  }

  // 3. Nothing showable: the short summary the controller computed, never the envelope. When even that
  //    is missing, fall back to the object's own non-envelope scalar fields as `key: value` lines so the
  //    card is still informative (e.g. `{ ok: true, path: "notes.md" }`).
  if (summary !== undefined && summary.length > 0) {
    return { text: summary, condensed: true };
  }
  const scalars = Object.entries(parsed)
    .filter(([k, v]) => !ENVELOPE_FIELDS.has(k) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean"))
    .map(([k, v]) => `${k}: ${String(v)}`);
  if (scalars.length > 0) {
    return { text: scalars.join("\n"), condensed: true };
  }
  // 4. Still nothing showable at the top level: a BOUNDED outline one level down, so an opaque
  //    (e.g. MCP) result stops rendering as the single word "done" while its content is discarded.
  const outline = outlineLines(parsed);
  return outline.length > 0 ? { text: outline.join("\n"), condensed: true } : { text: "done", condensed: true };
}

/** Max outline rows and max characters per row — the outline is a hint, never a second JSON wall. */
const OUTLINE_MAX_ROWS = 12;
const OUTLINE_MAX_CHARS = 160;

function outlineValue(value: unknown): string {
  if (typeof value === "string") { return value; }
  if (typeof value === "number" || typeof value === "boolean" || value === null) { return String(value); }
  if (Array.isArray(value)) { return `${value.length} item${value.length === 1 ? "" : "s"}`; }
  if (isObj(value)) {
    const keys = Object.keys(value).filter((k) => !ENVELOPE_FIELDS.has(k));
    return keys.slice(0, 6).join(", ");
  }
  return safeCompact(value);
}

function outlineLines(parsed: Record<string, unknown>): readonly string[] {
  const rows: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (ENVELOPE_FIELDS.has(key)) { continue; }
    const rendered = outlineValue(value).replace(/\s+/g, " ").trim();
    if (rendered.length === 0) { continue; }
    rows.push(`${key}: ${rendered.length > OUTLINE_MAX_CHARS ? `${rendered.slice(0, OUTLINE_MAX_CHARS)}…` : rendered}`);
    if (rows.length >= OUTLINE_MAX_ROWS) { break; }
  }
  return rows;
}

/**
 * the body of a `tool_search` card: the best match only. The search returns every tool that shares a word
 * with the query, so listing each one put unrelated tools (`organism_status`, `run_task_tree_society`) on the answer
 * screen beside the tool that ran. The header keeps the count, and `/verbose` keeps every row of the receipt.
 * Undefined for a result without a `results` list, which keeps the default presentation.
 */
function toolSearchCardBody(content: Record<string, unknown>): string | undefined {
  const results = content["results"];
  if (!Array.isArray(results)) return undefined;
  if (results.length === 0) return "no matching tools";
  const first: unknown = results[0];
  const best = isObj(first) && typeof first["name"] === "string" && first["name"].length > 0 ? first["name"] : undefined;
  if (best === undefined) return undefined;
  return results.length > 1 ? `best match: ${best} · /verbose lists all ${results.length}` : `best match: ${best}`;
}
