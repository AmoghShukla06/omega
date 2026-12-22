/**
 * tool-output-preview — the ONE place a settled `ToolResult` becomes what the transcript shows.
 *
 * Extracted from live-controller so the rule has a testable seam and exactly one owner. It produces
 * TWO strings per tool result:
 *
 *   - `output` — the card BODY: human-readable prose, always. Never Omega's own wire envelope.
 *   - `raw`    — the untouched pretty receipt, kept for `/verbose` so evidence is hidden, never destroyed.
 *
 * ORDER OF OPERATIONS matters and is the whole point of this module. The previous implementation
 * pretty-printed the structured content and then BYTE-SLICED it at 4000 chars. Every downstream
 * presenter recovered structure with `JSON.parse`, so the slice made all of them throw and bail —
 * a `memory_status` receipt (8.4 KB pretty) rendered as a wall of raw JSON. Summarising happens on the
 * STRUCTURED VALUE here, before any cap, so a cap can never break a parser again.
 */

import { formatTuiToolNotRun, toolFailureNextStep } from "./turn-error-copy.js";
import type { JsonObject, ToolResult } from "@omega/core";
import { ownField } from "../../own-fields.js";
import { NO_INTERACTIVE_CHANNEL_REFUSAL } from "../approval-decline-copy.js"; import { toolAllowlistRefusal } from "../tool-allowlist-refusal.js";
import { safeTuiDetailText, safeTuiText } from "./error-safety.js";
import { redactVisibleCredentialAndPathText } from "../sensitive-text-redaction.js";
import { credentialValueMustBeHidden, isCredentialKeyName } from "../credential-value.js";
import { sanitizeExternalTerminalText, stringifyTerminalSafeJson } from "../terminal-text-sanitizer.js";
import { toolResultBody, toolCardBody, isOmegaWireEnvelope } from "./tool-card-body.js";
import { taskTreeResultPresentation } from "./task-tree-result-presentation.js";

/** Bound the retained human-readable source. The compact card applies its own 4,000-character fold. */
const OUTPUT_MAX_CHARS = 64_000;
/**
 * Cap for the `/verbose` receipt. Deliberately far above a realistic status receipt (~8.4 KB pretty for
 * `memory_status`) so the raw evidence stays PARSEABLE for the verbose/status-board presenters.
 */
const RAW_MAX_CHARS = 64_000;
const BOUNDED_JSON_BUDGET = RAW_MAX_CHARS - 1_024;
const BOUNDED_JSON_MAX_DEPTH = 8;
const BOUNDED_JSON_MAX_PROPERTIES = 128;
const BOUNDED_JSON_MAX_ARRAY_ITEMS = 128;
const BOUNDED_JSON_MAX_STRING_CHARS = 60_000;
const BOUNDED_JSON_TRUNCATION = "…(truncated)";
/** Longer property keys are cut, which can hide that they name a credential. */
const JSON_KEY_MAX_CHARS = 512;

type JsonPreviewMark = { readonly parts: number; readonly chars: number };
/** An array item (no key) or an object property, in the order the writer prints them. */
type JsonPreviewEntry = { readonly key?: string; readonly value: unknown };

/** A writer that refuses to build anything beyond the raw receipt budget. */
class BoundedJsonWriter {
  private readonly parts: string[] = [];
  private chars = 0;

  public constructor(private readonly maxChars: number) {}

  public get remaining(): number {
    return this.maxChars - this.chars;
  }

  public mark(): JsonPreviewMark {
    return { parts: this.parts.length, chars: this.chars };
  }

  public rollback(mark: JsonPreviewMark): void {
    this.parts.length = mark.parts;
    this.chars = mark.chars;
  }

  public append(text: string): boolean {
    return this.appendWithReserve(text, 0);
  }

  public appendWithReserve(text: string, reservedChars: number): boolean {
    if (this.chars + text.length + reservedChars > this.maxChars) return false;
    this.parts.push(text);
    this.chars += text.length;
    return true;
  }

  public text(): string {
    return this.parts.join("");
  }
}

function boundedJsonText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}${BOUNDED_JSON_TRUNCATION}` : value;
}

function jsonIndent(depth: number): string {
  return " ".repeat(depth * 2);
}

function isOmittedJsonProperty(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

const JSON_TRUNCATED_VALUE = JSON.stringify(BOUNDED_JSON_TRUNCATION);
const JSON_TRUNCATED_PROPERTY = `${JSON.stringify("…")}: ${JSON_TRUNCATED_VALUE}`;
const JSON_CIRCULAR = JSON.stringify("[Circular]");
/** Later siblings this short are reserved whole, so an `exitCode` after a long stdout survives. */
const SMALL_JSON_MAX_CHARS = 1_024;

/** The items or printable own properties of a container; one entry past the cap means "more". */
function jsonPreviewEntries(value: object): JsonPreviewEntry[] {
  const entries: JsonPreviewEntry[] = [];
  if (Array.isArray(value)) {
    for (let index = 0; index < Math.min(value.length, BOUNDED_JSON_MAX_ARRAY_ITEMS + 1); index += 1) {
      entries.push({ value: value[index] });
    }
    return entries;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const propertyValue = record[key];
    if (isOmittedJsonProperty(propertyValue)) continue;
    // Every later check (a credential name, a key too long to print) reads the key the receipt prints.
    entries.push({ key: terminalSafeJsonString(key), value: propertyValue });
    if (entries.length > BOUNDED_JSON_MAX_PROPERTIES) break;
  }
  return entries;
}

function jsonEntryCap(value: object): number {
  return Array.isArray(value) ? BOUNDED_JSON_MAX_ARRAY_ITEMS : BOUNDED_JSON_MAX_PROPERTIES;
}

function jsonPropertyKey(entry: JsonPreviewEntry): string {
  return entry.key === undefined ? "" : `${stringifyTerminalSafeJson(boundedJsonText(entry.key, JSON_KEY_MAX_CHARS))}: `;
}

/**
 * The writer's complete text for a value that needs no truncation and fits in `maxChars`, else undefined.
 * Its length is what a later sibling reserves, and the writer prints exactly this text when given that much.
 */
function smallJsonText(
  value: unknown,
  depth: number,
  active: WeakSet<object>,
  arrayElement: boolean,
  maxChars = SMALL_JSON_MAX_CHARS,
): string | undefined {
  let text: string | undefined;
  if (value === null) text = "null";
  else if (typeof value === "number") text = Number.isFinite(value) ? String(value) : "null";
  else if (typeof value === "boolean") text = String(value);
  else if (typeof value === "string" || typeof value === "bigint") {
    const stringValue = String(value);
    text = stringValue.length <= maxChars ? jsonStringText(stringValue) : undefined;
  }
  else if (isOmittedJsonProperty(value)) text = arrayElement ? "null" : undefined;
  else if (depth < BOUNDED_JSON_MAX_DEPTH && !active.has(value as object)) {
    text = smallContainerText(value as object, depth, active, maxChars);
  }
  return text !== undefined && text.length <= maxChars ? text : undefined;
}

function smallContainerText(
  value: object,
  depth: number,
  active: WeakSet<object>,
  maxChars: number,
): string | undefined {
  const array = Array.isArray(value);
  const entries = jsonPreviewEntries(value);
  if (entries.length === 0) return array ? "[]" : "{}";
  // Every entry takes at least its separator, indent and one character.
  if (entries.length > jsonEntryCap(value) || entries.length * (3 + 2 * (depth + 1)) > maxChars) return undefined;
  let text = array ? "[" : "{";
  active.add(value);
  try {
    for (const [index, entry] of entries.entries()) {
      if (entry.key !== undefined && entry.key.length > JSON_KEY_MAX_CHARS) return undefined;
      text += `${index === 0 ? "" : ","}\n${jsonIndent(depth + 1)}${jsonPropertyKey(entry)}`;
      const item = smallJsonText(entry.value, depth + 1, active, array, maxChars - text.length);
      if (item === undefined) return undefined;
      text += item;
    }
  } finally {
    active.delete(value);
  }
  return `${text}\n${jsonIndent(depth)}${array ? "]" : "}"}`;
}

/** A non-empty container cut down to its truncation marker. */
function markerJsonLength(depth: number, array: boolean): number {
  const [open, close, marker] = array ? ["[", "]", JSON_TRUNCATED_VALUE] : ["{", "}", JSON_TRUNCATED_PROPERTY];
  return `${open}\n${jsonIndent(depth + 1)}${marker}\n${jsonIndent(depth)}${close}`.length;
}

/** The fewest characters the writer is guaranteed to fit a value in: whole when short, else a marker. */
function minimumJsonValueLength(
  value: unknown,
  depth: number,
  active: WeakSet<object>,
  arrayElement: boolean,
): number {
  if (typeof value === "string" || typeof value === "bigint") {
    const stringValue = String(value);
    return stringValue.length <= 1_024 ? jsonStringText(stringValue).length : JSON_TRUNCATED_VALUE.length;
  }
  if (typeof value !== "object" || value === null) {
    return smallJsonText(value, depth, active, arrayElement)?.length ?? 0;
  }
  if (depth >= BOUNDED_JSON_MAX_DEPTH) return JSON_TRUNCATED_VALUE.length;
  if (active.has(value)) return JSON_CIRCULAR.length;
  return smallJsonText(value, depth, active, arrayElement)?.length ?? markerJsonLength(depth, Array.isArray(value));
}

/** The same, once later siblings must give way: strings and containers may shrink to their markers. */
function compactJsonValueLength(value: unknown, depth: number, minimum: number): number {
  if (typeof value === "string" || typeof value === "bigint") return Math.min(minimum, JSON_TRUNCATED_VALUE.length);
  if (typeof value === "object" && value !== null) return Math.min(minimum, markerJsonLength(depth, Array.isArray(value)));
  return minimum;
}

/**
 * How far past a string cut redaction looks. Some credentials are recognised only by the text after them
 * (a URL password by its `@host`, a JWT by its last segment, a key by its full length), and the receipt's
 * final safeTuiText pass cannot see past the cut. 8 KiB covers any credential that fits in an HTTP header.
 */
const REDACTION_LOOKAHEAD_CHARS = 8_192;

/**
 * One JSON string as the receipt's final safeTuiText pass reads it. That pass sanitizes the receipt as one
 * text, so a sequence left open in one key or value could swallow the next; each string is sanitized alone.
 */
function terminalSafeJsonString(value: string): string {
  if (sanitizeExternalTerminalText(value) === value) return value;
  const text = sanitizeExternalTerminalText(JSON.stringify(value));
  try {
    return JSON.parse(text) as string;
  } catch {
    // A removed sequence took an escape's backslash, so a backslash left bare reads two ways: as written, as
    // the final pass's text redaction reads it, or as an escape. Judge it both ways.
    const body = text.slice(1, -1);
    const literal = body.replace(/\\(["\\/])/gu, "$1");
    if (isCredentialKeyName(literal)) return literal;
    return redactVisibleCredentialAndPathText(body)
      .replace(/\\(?:["\\/bfnrt]|u[\da-fA-F]{4})/gu, (escape) => JSON.parse(`"${escape}"`) as string);
  }
}

/** A string as JSON text the final pass leaves unchanged, so it judges exactly what this writer judged. */
function jsonStringText(value: string): string {
  return stringifyTerminalSafeJson(terminalSafeJsonString(value));
}

/** What the receipt's final safeTuiText pass does to one JSON string value, applied before a cut instead. */
function redactedJsonString(value: string): string {
  return redactVisibleCredentialAndPathText(terminalSafeJsonString(value));
}

const JSON_REDACTED_VALUE = JSON.stringify("[redacted]");

function boundedStringJson(
  writer: BoundedJsonWriter,
  value: string,
  reservedChars: number,
  credentialKey: boolean,
): boolean {
  if (value.length <= BOUNDED_JSON_MAX_STRING_CHARS && writer.appendWithReserve(jsonStringText(value), reservedChars)) {
    return true;
  }
  const available = writer.remaining - reservedChars;
  if (available < JSON_TRUNCATED_VALUE.length) return false;

  // Under a credential-named key the final pass judges the value itself, and a cut prefix can pass for
  // harmless (a leading `/`, a URL whose `@` fell past the cut). Judge the whole value here instead.
  if (credentialKey && credentialValueMustBeHidden(terminalSafeJsonString(value))) {
    return writer.appendWithReserve(JSON_REDACTED_VALUE, reservedChars);
  }

  // Cut redacted text only, redacted with the text after the cut in view. The window's own end is a raw
  // cut, so its last lookahead's worth is never shown.
  const maxChars = Math.min(available - JSON_TRUNCATED_VALUE.length, BOUNDED_JSON_MAX_STRING_CHARS);
  const window = value.slice(0, Math.max(0, maxChars) + REDACTION_LOOKAHEAD_CHARS);
  const head = maxChars > 0 ? redactedJsonString(window) : "";
  const truncated = (length: number): string => stringifyTerminalSafeJson(`${head.slice(0, length)}${BOUNDED_JSON_TRUNCATION}`);
  let low = 0;
  let high = Math.max(0, Math.min(maxChars, window.length < value.length ? head.length - REDACTION_LOOKAHEAD_CHARS : head.length));
  while (low < high) {
    const candidateLength = Math.ceil((low + high) / 2);
    if (truncated(candidateLength).length <= available) low = candidateLength;
    else high = candidateLength - 1;
  }
  return writer.appendWithReserve(truncated(low), reservedChars);
}

/**
 * Pretty-print structured content without first materialising the complete JSON document. Large strings,
 * arrays, objects, and deep/cyclic branches are replaced while the writer is still under the raw budget.
 * `credentialKey` marks a value under a credential-named key; array items inherit it, as in redactJsonValue.
 *
 * Invariant: given at least `minimumJsonValueLength` beyond `reservedChars`, this always succeeds, so a
 * container can reserve exactly what its later entries need and still write every one of them.
 */
function writeBoundedJsonValue(
  writer: BoundedJsonWriter,
  value: unknown,
  depth: number,
  active: WeakSet<object>,
  arrayElement = false,
  reservedChars = 0,
  credentialKey = false,
): boolean {
  if (value === null) return writer.appendWithReserve("null", reservedChars);
  if (typeof value === "string") return boundedStringJson(writer, value, reservedChars, credentialKey);
  if (typeof value === "number") return writer.appendWithReserve(Number.isFinite(value) ? String(value) : "null", reservedChars);
  if (typeof value === "boolean") return writer.appendWithReserve(value ? "true" : "false", reservedChars);
  if (typeof value === "bigint") return boundedStringJson(writer, String(value), reservedChars, credentialKey);
  if (isOmittedJsonProperty(value)) return arrayElement
    ? writer.appendWithReserve("null", reservedChars)
    : false;
  if (depth >= BOUNDED_JSON_MAX_DEPTH) return writer.appendWithReserve(JSON_TRUNCATED_VALUE, reservedChars);

  const object = value as object;
  if (active.has(object)) return writer.appendWithReserve(JSON_CIRCULAR, reservedChars);
  const small = smallJsonText(object, depth, active, arrayElement);
  if (small !== undefined && writer.appendWithReserve(small, reservedChars)) return true;
  active.add(object);
  try {
    return writeBoundedJsonContainer(writer, object, depth, active, reservedChars, credentialKey);
  } finally {
    active.delete(object);
  }
}

function writeBoundedJsonContainer(
  writer: BoundedJsonWriter,
  value: object,
  depth: number,
  active: WeakSet<object>,
  reservedChars: number,
  credentialKey: boolean,
): boolean {
  const array = Array.isArray(value);
  const entries = jsonPreviewEntries(value);
  const separator = `,\n${jsonIndent(depth + 1)}`;
  const closeReserve = depth * 2 + 2;
  const marker = array ? JSON_TRUNCATED_VALUE : JSON_TRUNCATED_PROPERTY;
  const markerReserve = separator.length + marker.length;
  // With no room for even a one-character entry beside the marker, skip measuring the entries.
  const roomy = writer.remaining - reservedChars >= 3 + jsonIndent(depth + 1).length + markerReserve + closeReserve;
  const planned = (roomy ? entries.slice(0, jsonEntryCap(value)) : []).map((entry) => {
    const credential = entry.key === undefined ? credentialKey : isCredentialKeyName(entry.key);
    // A cut key no longer names the credential for the final pass, so its value is hidden here.
    const shown = credential && entry.key !== undefined && entry.key.length > JSON_KEY_MAX_CHARS ? "[redacted]" : entry.value;
    const exact = minimumJsonValueLength(shown, depth + 1, active, array);
    return { key: jsonPropertyKey(entry), value: shown, credential, exact, compact: compactJsonValueLength(shown, depth + 1, exact) };
  });
  // What every later entry needs: whole when short, or (objects only) shrunk to markers.
  let exactTail = planned.reduce((sum, entry) => sum + separator.length + entry.key.length + entry.exact, 0);
  let compactTail = planned.reduce((sum, entry) => sum + separator.length + entry.key.length + entry.compact, 0);

  const mark = writer.mark();
  if (!writer.appendWithReserve(array ? "[" : "{", reservedChars)) return false;
  let count = 0;
  let truncated = planned.length < entries.length;
  for (const entry of planned) {
    exactTail -= separator.length + entry.key.length + entry.exact;
    compactTail -= separator.length + entry.key.length + entry.compact;
    const prefix = `${count === 0 ? `\n${jsonIndent(depth + 1)}` : separator}${entry.key}`;
    const fixed = reservedChars + closeReserve + markerReserve + prefix.length;
    // Keep later entries whole when they all still fit; otherwise let later properties shrink to markers;
    // otherwise this entry takes what is left and the rest give way to the container's marker.
    const tail = fixed + entry.exact + exactTail <= writer.remaining
      ? exactTail
      : !array && fixed + entry.compact + compactTail <= writer.remaining ? compactTail : 0;
    const itemMark = writer.mark();
    const childReserve = reservedChars + closeReserve + markerReserve + tail;
    if (
      !writer.appendWithReserve(prefix, childReserve)
      || !writeBoundedJsonValue(writer, entry.value, depth + 1, active, array, childReserve, entry.credential)
    ) {
      writer.rollback(itemMark);
      truncated = true;
      break;
    }
    count += 1;
  }
  if (truncated) {
    const prefix = count === 0 ? `\n${jsonIndent(depth + 1)}` : separator;
    if (!writer.appendWithReserve(`${prefix}${marker}`, reservedChars + closeReserve)) {
      writer.rollback(mark);
      return false;
    }
    count += 1;
  }
  if (!writer.append(count > 0 ? `\n${jsonIndent(depth)}${array ? "]" : "}"}` : array ? "]" : "}")) {
    writer.rollback(mark);
    return false;
  }
  return true;
}

function boundedPrettyJson(value: unknown): string {
  const writer = new BoundedJsonWriter(BOUNDED_JSON_BUDGET);
  if (!writeBoundedJsonValue(writer, value, 0, new WeakSet<object>())) {
    return JSON.stringify({ "…": BOUNDED_JSON_TRUNCATION });
  }
  return writer.text();
}

export interface ToolOutputPreview {
  /** The card body — human-readable, never a raw JSON envelope. */
  readonly output: string;
  /** The full pretty receipt for `/verbose`. Absent when `output` already IS the raw text. */
  readonly raw?: string;
}

function cap(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}\n…(truncated)` : value;
}

/** A unified-diff string an edit tool stashed in `result.content.evidence.diff` (UI-G5), if present. */
export function evidenceDiff(content: unknown): string | undefined {
  if (typeof content !== "object" || content === null) { return undefined; }
  const ev = (content as { evidence?: unknown }).evidence;
  if (typeof ev !== "object" || ev === null) { return undefined; }
  const diff = (ev as { diff?: unknown }).diff;
  return typeof diff === "string" && diff.length > 0 ? diff : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What decides whether a settled call ran at all. */
type SettledCall = Pick<ToolResult, "name" | "ok" | "content" | "error" | "metadata">;

/** The card of a call that never ran (declined, refused by a rule, skipped), or undefined when it ran. */
function notRunPreview(result: SettledCall): ToolOutputPreview | undefined {
  if (result.ok === false && result.metadata?.toolWithdrawn === true && result.error === "tool withdrawn") {
    return { output: `Tool ${safeTuiText(result.name)}: tool withdrawn. Check /mcp or /tools before retrying.` };
  }
  if (result.ok === false && typeof result.error === "string" && result.error.length > 0) {
    // Core uses runtimeToolDenied for both deniedTools and allowlist exclusions. The reason distinguishes them.
    if (result.metadata != null && ownField(result.metadata, "runtimeToolDenied") === true && result.error.endsWith(" (not in its runtime tool allowlist).")) {
      const notInSession = toolAllowlistRefusal(result.name, result.error);
      const name = safeTuiDetailText(result.name), detail = safeTuiDetailText(result.error);
      return { output: [
        `Tool ${name} was not allowed in this run — the runtime tool allowlist excluded it.${notInSession === undefined ? "" : ` [${notInSession.code}]`} [TUI-TOOL-008]`,
        notInSession === undefined ? detail : `${notInSession.cause} (${detail})`,
        notInSession !== undefined && result.name === "load_skill" ? `Next: ${notInSession.next}` : `Type /tools to see the session's tool inventory, then ask for the task using a tool this run permits.${notInSession === undefined ? "" : ` Next: ${notInSession.next}`}`
      ].join("\n") };
    }
    // GATE-CT-009 — a decline and a skip are not failures; they get their own card and their own
    // next step.
    const notRun = formatTuiToolNotRun(result.name, result.error, result.content);
    if (notRun !== undefined) {
      return { output: notRun };
    }
    if (result.error.startsWith(NO_INTERACTIVE_CHANNEL_REFUSAL) && isJsonObject(result.content) && ownField(result.content, "approval") === "rejected") {
      return { output: safeTuiText(result.error) };
    }
    // The gate rejected the call for a reason no card above names. It still did not run.
    if (isJsonObject(result.content) && ownField(result.content, "approval") === "rejected") {
      return { output: `Tool ${result.name} was not run. [TUI-TOOL-012] ${safeTuiDetailText(result.error)}\nNothing failed and nothing was changed.` };
    }
  }
  return undefined;
}

/** True when a failed result is a call the tool never started: the operator or a rule stopped it. */
export function toolCallNeverRan(result: SettledCall): boolean {
  return notRunPreview(result) !== undefined;
}

/**
 * The tool result's presentation for the card (ST2c): error when failed, else a human summary of its
 * content, plus the raw receipt for `/verbose`.
 *
 * An edit tool's unified diff (evidence.diff) is preferred and passed through VERBATIM so the card
 * renders a clean diff (UI-G5/ST12) and `filesTouchedInDiffs` can still read `tool.output` as a diff.
 */
export function previewToolResult(result: ToolResult, summary?: string): ToolOutputPreview {
  const notRun = notRunPreview(result);
  if (notRun !== undefined) return notRun;
  if (result.ok === false && typeof result.error === "string" && result.error.length > 0) {
    // The CAUSE is in hand and must be rendered. Dropping it left every failed tool reading
    // "Tool X couldn't complete. [TUI-TOOL-001] Check the connection and configuration, then retry." — the
    // same eleven words whether the selector was wrong, the site served a CAPTCHA, or the browser had died.
    // The model already receives `result.error` verbatim on the tool result, so withholding it from the
    // transcript only blinded the operator and every offline analysis of a run. `safeTuiDetailText` applies the
    // same redaction + one-line cap to the cause that this module applies to all other external text.
    const next = toolFailureNextStep(result.error);
    return { output: `Tool ${result.name} couldn't complete. [TUI-TOOL-001] ${safeTuiDetailText(result.error)}${next === undefined ? "" : `\n${next}`}` };
  }
  const content = result.content;
  if (content === undefined || content === null) { return { output: "" }; }
  const diff = evidenceDiff(content);
  if (diff !== undefined) {
    return { output: cap(safeTuiText(diff), OUTPUT_MAX_CHARS) };
  }
  if (typeof content === "string") {
    // A STRING that is actually an Omega envelope (managed lane, some adapters) used to be capped
    // first. The 4000-char slice broke JSON.parse in every presenter and dumped the wall. Reduce
    // the VALUE before any cap; a markerless JSON DOCUMENT stays verbatim (toolCardBody).
    const trimmed = content.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const asCard = toolCardBody(content, summary);
        if (asCard.condensed || isOmegaWireEnvelope(content)) {
          // Named presenters (memory_status board, stdout, …) live on toolResultBody. Using the
          // string-card outline here turned a managed-lane status receipt into `ok: true\nprotocol:`.
          const taskTree = taskTreeResultPresentation(result.name, parsed, result.ok !== false);
          const body = taskTree?.detail ?? toolResultBody(result.name, parsed, summary).text;
          const raw = cap(safeTuiText(content), RAW_MAX_CHARS);
          const output = cap(safeTuiText(body), OUTPUT_MAX_CHARS);
          return { output: output.length > 0 ? output : raw, raw };
        }
      } catch {
        // Invalid JSON — fall through to the plain-string cap.
      }
    }
    return { output: cap(safeTuiText(content), OUTPUT_MAX_CHARS) };
  }
  // STRUCTURED content: summarise the VALUE (no cap in play), then cap the prose.
  const taskTree = taskTreeResultPresentation(result.name, content, result.ok !== false);
  const body = taskTree?.detail ?? toolResultBody(result.name, content, summary).text;
  const rawPretty = (() => {
    try { return boundedPrettyJson(content); } catch { return String(content); }
  })();
  const raw = cap(safeTuiText(rawPretty), RAW_MAX_CHARS);
  const output = cap(safeTuiText(body), OUTPUT_MAX_CHARS);
  // Never emit an empty body when a receipt exists — the raw stays reachable through `/verbose`.
  return { output: output.length > 0 ? output : raw, raw };
}

/** Back-compatible single-string preview (the card body only). */
export function previewToolOutput(result: ToolResult, summary?: string): string {
  return previewToolResult(result, summary).output;
}

/** Exposed for the status-board presenter: is this receipt still parseable structure? */
export function parseReceipt(raw: string): JsonObject | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) { return undefined; }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
