/**
 * K1-CP-1 decision display only. Never feed a projection back to execution,
 * matching, URL handling, grants or requests. Generic K3 sanitizers are separate.
 *
 * Project EACH original field before composition. Text tokens preserve original
 * printable units; only the display layer doubles literal backslashes. A mapped
 * redaction is atomic and carries its pre-redaction source span. All other atoms
 * are original Unicode scalars (including an unsafe scalar's two UTF-16 units).
 * Missing/forged maps and failed operations throw, never return an allowing fallback.
 * Surface owners must catch errors by blocking grants, not decline. This helper
 * does not implement grant handlers, terminal cell widths, wrapping, seen ledgers,
 * warning fitting, or required-change coverage; those remain integration gates.
 */
import { types as utilTypes } from "node:util";
import { ownField } from "../own-fields.js";

/** No legend wording was frozen. Surfaces must not treat this as a ready legend. */
export const DECISION_MARKER_LEGEND_WORDS_PENDING = null;

// fi-security freeze 09c532df: enumerated Unicode 16.0.0 Cf + terminal union.
// No runtime Unicode-property escape, category inference or Studio parity claim.
const UNSAFE_RANGES: readonly (readonly [number, number])[] = Object.freeze([
  [0x0000, 0x0008], [0x000b, 0x001f], [0x007f, 0x009f], [0x2028, 0x2029],
  [0x00ad, 0x00ad], [0x0600, 0x0605], [0x061c, 0x061c], [0x06dd, 0x06dd],
  [0x070f, 0x070f], [0x0890, 0x0891], [0x08e2, 0x08e2], [0x180e, 0x180e],
  [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x206f],
  [0xfeff, 0xfeff], [0xfff9, 0xfffb], [0x110bd, 0x110bd], [0x110cd, 0x110cd],
  [0x13430, 0x1343f], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a],
  [0xe0001, 0xe0001], [0xe0020, 0xe007f]
].map(([lo, hi]) => Object.freeze([lo!, hi!] as const)));
// The same ranges sorted by start, as two parallel arrays for isDecisionUnsafeCodePoint's binary search.
const SORTED_RANGES = [...UNSAFE_RANGES].sort((a, b) => a[0] - b[0]);
const UNSAFE_LOW = Int32Array.from(SORTED_RANGES, ([lo]) => lo);
const UNSAFE_HIGH = Int32Array.from(SORTED_RANGES, ([, hi]) => hi);
for (let i = 1; i < SORTED_RANGES.length; i++) {
  if (UNSAFE_LOW[i]! <= UNSAFE_HIGH[i - 1]!) throw new Error("decision-surface UNSAFE_RANGES overlap");
}

type ErrorCode = "K1_INVALID_INPUT" | "K1_MISSING_MAP" | "K1_REDACTION_FAILED" | "K1_ATOM_DOES_NOT_FIT" | "K1_JSON_INVALID";
export class DecisionProjectionError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
    this.name = "DecisionProjectionError";
  }
}
function fail(code: ErrorCode): never { throw new DecisionProjectionError(code); }
function requireString(value: unknown): asserts value is string {
  if (typeof value !== "string") fail("K1_INVALID_INPUT");
}
function requireUnits(value: number, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) fail("K1_INVALID_INPUT");
}

/** Cs arguments are isolated units here; a field scanner first consumes valid pairs. */
export function isDecisionUnsafeCodePoint(codePoint: number): boolean {
  requireUnits(codePoint);
  if (codePoint > 0x10ffff) fail("K1_INVALID_INPUT");
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return true;
  // Binary search of the sorted, disjoint ranges. A `.some` over the frozen pairs cost about 2 µs per call, and this runs
  // once for every scalar of every displayed field (K1-P03 spent 2 s of its 5 s budget in it).
  let low = 0, high = UNSAFE_LOW.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    if (codePoint < UNSAFE_LOW[middle]!) high = middle - 1;
    else if (codePoint > UNSAFE_HIGH[middle]!) low = middle + 1;
    else return true;
  }
  return false;
}

/** Inspect originals BEFORE redaction, parsing loss, display encoding or clipping. */
export function hasHiddenDecisionText(original: string): boolean {
  requireString(original);
  for (const scalar of original) if (isDecisionUnsafeCodePoint(scalar.codePointAt(0)!)) return true;
  return false;
}

interface SourceSpan {
  readonly fieldId: string;
  readonly sourceStart: number;
  readonly sourceEnd: number;
}
export type DecisionToken = SourceSpan & (
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "marker"; readonly units: readonly number[] }
);
export interface DecisionProjection {
  readonly fieldId: string;
  readonly sourceUnits: number;
  readonly hasHidden: boolean;
  readonly tokens: readonly DecisionToken[];
}
export interface DecisionRedaction {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}
export type DecisionLayout = "verbatim" | "preview";
export interface DecisionDisplaySpan extends SourceSpan {
  readonly displayStart: number;
  readonly displayEnd: number;
}
export interface DecisionDisplay {
  readonly fieldId: string;
  readonly text: string;
  readonly spans: readonly DecisionDisplaySpan[];
  readonly totalSourceUnits: number;
  readonly sourceStart: number;
  readonly sourceEnd: number;
  /** Original hidden provenance survives even when clipped or completely masked. */
  readonly hasHidden: boolean;
  /** Source coverage only, NOT a claim of physical painting, warning fit or approval. */
  readonly complete: boolean;
}
interface Atom {
  readonly sourceStart: number;
  readonly sourceEnd: number;
  readonly tokens: readonly DecisionToken[];
}
// Identity plus immutability makes absent, edited or JSON-copied provenance fail closed.
// Serialized maps must be re-projected from original fields, not asserted as trusted.
const projectionAtoms = new WeakMap<DecisionProjection, readonly Atom[]>();
const knownDisplays = new WeakSet<DecisionDisplay>();

function tokensFor(fieldId: string, text: string, start: number, replacementEnd?: number): DecisionToken[] {
  const tokens: DecisionToken[] = [];
  let offset = 0;
  for (const scalar of text) {
    const span = {
      fieldId,
      sourceStart: replacementEnd === undefined ? start + offset : start,
      sourceEnd: replacementEnd === undefined ? start + offset + scalar.length : replacementEnd
    };
    if (isDecisionUnsafeCodePoint(scalar.codePointAt(0)!)) {
      const units = Object.freeze(scalar.split("").map((unit) => unit.charCodeAt(0)));
      tokens.push(Object.freeze({ ...span, kind: "marker", units }));
    } else {
      tokens.push(Object.freeze({ ...span, kind: "text", text: scalar }));
    }
    offset += scalar.length;
  }
  return tokens;
}
function rawAtoms(fieldId: string, text: string, start: number): Atom[] {
  return tokensFor(fieldId, text, start).map((token) => Object.freeze({
    sourceStart: token.sourceStart, sourceEnd: token.sourceEnd, tokens: Object.freeze([token])
  }));
}
/** One atom per scalar: spreading them into push() overflows the call stack past ~125K arguments. */
function pushAll(target: Atom[], items: readonly Atom[]): void {
  for (const item of items) target.push(item);
}
function finishProjection(fieldId: string, sourceUnits: number, hasHidden: boolean, atoms: Atom[]): DecisionProjection {
  const tokens = Object.freeze(atoms.flatMap((atom) => atom.tokens));
  const projection = Object.freeze({ fieldId, sourceUnits, hasHidden, tokens });
  projectionAtoms.set(projection, Object.freeze(atoms));
  return projection;
}
function requireField(fieldId: string, original: string): void {
  requireString(fieldId);
  requireString(original);
  if (fieldId.length === 0) fail("K1_INVALID_INPUT");
}

export function projectDecisionField(fieldId: string, original: string): DecisionProjection {
  requireField(fieldId, original);
  return finishProjection(fieldId, original.length, hasHiddenDecisionText(original), rawAtoms(fieldId, original, 0));
}

function scalarBoundary(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

// Strict data-only adapter inputs are intentional: no getter/toJSON execution or
// omitted non-JSON properties. After descriptor validation, use the canonical
// field reader; this is not a replacement for ownField's general object contract.
function dataField(object: object, key: PropertyKey, enumerable = true): unknown {
  if (utilTypes.isProxy(object)) fail("K1_INVALID_INPUT");
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor === undefined || !Object.hasOwn(descriptor, "value") || descriptor.enumerable !== enumerable) {
    fail("K1_INVALID_INPUT");
  }
  return ownField(object, key);
}

/**
 * The caller's existing policy receives ORIGINAL text, never marker spellings.
 * It supplies sorted, disjoint UTF-16 replacement spans, not an unmapped string.
 * Unchanged gaps are retained exactly. Empty replacements and scalar-splitting
 * boundaries fail closed. Each replacement is one atomic source-mapped group;
 * its tokens share that group's span, so use display.spans for coverage counts.
 */
export function projectRedactedDecisionField(
  fieldId: string,
  original: string,
  redact: (original: string) => readonly DecisionRedaction[]
): DecisionProjection {
  requireField(fieldId, original);
  let hidden = hasHiddenDecisionText(original);
  try {
    const edits = redact(original);
    if (!Array.isArray(edits) || utilTypes.isProxy(edits) || Object.getPrototypeOf(edits) !== Array.prototype) {
      fail("K1_REDACTION_FAILED");
    }
    const atoms: Atom[] = [];
    let cursor = 0;
    for (let index = 0; index < edits.length; index++) {
      const edit = dataField(edits, String(index));
      if (edit === null || typeof edit !== "object") fail("K1_REDACTION_FAILED");
      const start = dataField(edit, "start");
      const end = dataField(edit, "end");
      const replacement = dataField(edit, "replacement");
      if (typeof start !== "number" || typeof end !== "number") fail("K1_REDACTION_FAILED");
      requireUnits(start); requireUnits(end);
      requireString(replacement);
      if (start < cursor || end <= start || end > original.length || replacement.length === 0
        || !scalarBoundary(original, start) || !scalarBoundary(original, end)) fail("K1_REDACTION_FAILED");
      pushAll(atoms, rawAtoms(fieldId, original.slice(cursor, start), cursor));
      const tokens = Object.freeze(tokensFor(fieldId, replacement, start, end));
      atoms.push(Object.freeze({ sourceStart: start, sourceEnd: end, tokens }));
      hidden = hidden || hasHiddenDecisionText(replacement);
      cursor = end;
    }
    pushAll(atoms, rawAtoms(fieldId, original.slice(cursor), cursor));
    return finishProjection(fieldId, original.length, hidden, atoms);
  } catch {
    // No original payload, replacement or policy exception is exposed by an error.
    return fail("K1_REDACTION_FAILED");
  }
}

function markerText(units: readonly number[]): string {
  return units.map((unit) => `\\u${unit.toString(16).padStart(4, "0")}`).join("");
}
function requireLayout(layout: DecisionLayout): void {
  if (layout !== "verbatim" && layout !== "preview") fail("K1_INVALID_INPUT");
}
function displayToken(token: DecisionToken, layout: DecisionLayout): string {
  if (token.kind === "marker") return markerText(token.units);
  // Text tokens are one original scalar. No regex, normalization or sequence parser.
  if (token.text === "\\") return "\\\\";
  if (token.text === "\t" && layout === "preview") return "  ";
  return token.text;
}
function makeDisplay(
  fieldId: string, text: string, spans: DecisionDisplaySpan[], totalSourceUnits: number,
  sourceStart: number, sourceEnd: number, hasHidden: boolean
): DecisionDisplay {
  const display = Object.freeze({
    fieldId, text, spans: Object.freeze(spans.map((span) => Object.freeze(span))),
    totalSourceUnits, sourceStart, sourceEnd, hasHidden,
    complete: sourceStart === 0 && sourceEnd === totalSourceUnits
  });
  knownDisplays.add(display);
  return display;
}

/** Preview is the ONLY mode that turns TAB into exactly two ASCII spaces. LF stays. */
export function layoutDecisionProjection(projection: DecisionProjection, layout: DecisionLayout = "verbatim"): DecisionDisplay {
  const atoms = projectionAtoms.get(projection);
  if (atoms === undefined) fail("K1_MISSING_MAP");
  requireLayout(layout);
  const chunks: string[] = [];
  const spans: DecisionDisplaySpan[] = [];
  let offset = 0;
  for (const atom of atoms) {
    const text = atom.tokens.map((token) => displayToken(token, layout)).join("");
    chunks.push(text);
    spans.push({ fieldId: projection.fieldId, sourceStart: atom.sourceStart, sourceEnd: atom.sourceEnd,
      displayStart: offset, displayEnd: offset + text.length });
    offset += text.length;
  }
  return makeDisplay(projection.fieldId, chunks.join(""), spans, projection.sourceUnits, 0, projection.sourceUnits, projection.hasHidden);
}
function requireDisplay(display: DecisionDisplay): void {
  if (!knownDisplays.has(display)) fail("K1_MISSING_MAP");
}

/** displayUnits are UTF-16 representation units, NOT terminal columns or raw bytes. */
export function measureDecisionDisplay(display: DecisionDisplay): {
  readonly sourceUnits: number; readonly displayUnits: number; readonly complete: boolean;
} {
  requireDisplay(display);
  return Object.freeze({ sourceUnits: display.sourceEnd - display.sourceStart, displayUnits: display.text.length, complete: display.complete });
}
function displayView(display: DecisionDisplay, first: number, last: number): DecisionDisplay {
  const selected = display.spans.slice(first, last);
  const from = selected[0]?.displayStart ?? 0;
  const to = selected[selected.length - 1]?.displayEnd ?? from;
  const start = selected[0]?.sourceStart ?? display.sourceStart;
  const end = selected[selected.length - 1]?.sourceEnd ?? start;
  return makeDisplay(display.fieldId, display.text.slice(from, to), selected.map((span) => ({
    ...span, displayStart: span.displayStart - from, displayEnd: span.displayEnd - from
  })), display.totalSourceUnits, start, end, display.hasHidden);
}

/** Prefix clip, measured in original UTF-16 units, never inside an atomic span. */
export function clipDecisionDisplay(display: DecisionDisplay, maxSourceUnits: number): DecisionDisplay {
  requireDisplay(display);
  requireUnits(maxSourceUnits);
  let end = 0;
  while (end < display.spans.length && display.spans[end]!.sourceEnd - display.sourceStart <= maxSourceUnits) end++;
  return displayView(display, 0, end);
}

/**
 * Source-budget pages of the SAME final string. A too-large scalar/redaction
 * fails rather than disappearing or crediting a partial marker. Renderer-owned
 * physical paging still must measure/paint these strings and commit seen spans.
 */
export function pageDecisionDisplay(display: DecisionDisplay, maxSourceUnits: number): readonly DecisionDisplay[] {
  requireDisplay(display);
  requireUnits(maxSourceUnits, 1);
  const pages: DecisionDisplay[] = [];
  let first = 0;
  let used = 0;
  for (let index = 0; index < display.spans.length; index++) {
    const span = display.spans[index]!;
    const units = span.sourceEnd - span.sourceStart;
    if (units > maxSourceUnits) fail("K1_ATOM_DOES_NOT_FIT");
    if (used + units > maxSourceUnits) {
      pages.push(displayView(display, first, index));
      first = index;
      used = 0;
    }
    used += units;
  }
  pages.push(displayView(display, first, display.spans.length));
  return Object.freeze(pages);
}

function quoteTokens(text: string, displayLayout?: DecisionLayout): string {
  const tokens = tokensFor("json", text, 0);
  if (displayLayout !== undefined) {
    return JSON.stringify(tokens.map((token) => displayToken(token, displayLayout)).join(""));
  }
  // Marker identity is retained: a generated escape is JSON syntax, while an
  // original backslash is escaped by standard JSON quoting, never free-text doubling.
  return '"' + tokens.map((token) => token.kind === "marker"
    ? markerText(token.units) : JSON.stringify(token.text).slice(1, -1)).join("") + '"';
}
function serializeTree(redactedOriginal: unknown, displayLayout?: DecisionLayout): string {
  const ancestors = new Set<object>();
  const visit = (value: unknown): string => {
    if (value === null) return "null";
    if (typeof value === "string") return quoteTokens(value, displayLayout);
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "number" && Number.isFinite(value)) return Object.is(value, -0) ? "-0" : JSON.stringify(value);
    if (typeof value !== "object" || utilTypes.isProxy(value)) fail("K1_JSON_INVALID");
    if (ancestors.has(value)) fail("K1_JSON_INVALID");
    const prototype: unknown = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (prototype !== null && prototype !== (array ? Array.prototype : Object.prototype)) fail("K1_JSON_INVALID");
    ancestors.add(value);
    try {
      const keys = Reflect.ownKeys(value);
      if (keys.some((key) => typeof key !== "string")) fail("K1_JSON_INVALID");
      if (array) {
        const length = dataField(value, "length", false);
        if (typeof length !== "number") fail("K1_JSON_INVALID");
        requireUnits(length);
        if (keys.length !== length + 1) fail("K1_JSON_INVALID");
        const entries: string[] = [];
        for (let index = 0; index < length; index++) entries.push(visit(dataField(value, String(index))));
        return `[${entries.join(",")}]`;
      }
      return `{${keys.map((key) => `${quoteTokens(key as string, displayLayout)}:${visit(dataField(value, key))}`).join(",")}}`;
    } finally {
      ancestors.delete(value);
    }
  };
  try { return visit(redactedOriginal); }
  catch { return fail("K1_JSON_INVALID"); }
}

/**
 * Accept an ALREADY REDACTED ORIGINAL typed JSON tree, not projected text and
 * never sanitized JSON. The owner parses declared JSON, captures original hidden
 * provenance, and applies existing key/context-aware redaction before this call.
 * JSON.parse(output) restores those redacted original JSON values. This is an
 * encoder, not a redaction policy or a review-coverage map. Unsupported values
 * throw rather than silently dropping required keys, array items or exceptions.
 */
export function serializeDecisionJson(redactedOriginal: unknown): string {
  return serializeTree(redactedOriginal);
}

/** Distinct presentation API: parsed strings/keys are DISPLAY encodings, not originals. */
export function serializeDecisionDisplayJson(redactedOriginal: unknown, layout: DecisionLayout = "verbatim"): string {
  requireLayout(layout);
  return serializeTree(redactedOriginal, layout);
}
