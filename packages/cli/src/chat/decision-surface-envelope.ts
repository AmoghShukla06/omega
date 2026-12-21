// NEW file: packages/cli/src/chat/decision-surface-envelope.ts.
// Every K1-prefixed symbol below is NEW. The imported helper types exist at the seed.
import type { DecisionProjection, DecisionRedaction, DecisionLayout } from "./decision-surface-projection.js";
export interface K1SourceSpan {
  readonly fieldId: string;
  readonly sourceStart: number;
  readonly sourceEnd: number;
}
export type K1Source =
  | { readonly kind: "original"; readonly path: readonly (string | number)[] }
  | { readonly kind: "derived"; readonly operation: string; readonly parents: readonly K1SourceSpan[] }
  | { readonly kind: "lost-boundary"; readonly receivedPath: readonly (string | number)[]; readonly reason: string };
export interface K1FieldInput {
  readonly fieldId: string;
  readonly original: string;
  readonly source: K1Source;
  readonly role: "text" | "json-key" | "json-value";
  readonly originalKey?: string;
  readonly forceMask?: boolean;
}
export interface K1OriginalField extends K1FieldInput {
  readonly projection: DecisionProjection;
  readonly redactions: readonly DecisionRedaction[];
  readonly hasHidden: boolean;
}
export type K1Part =
  | { readonly kind: "literal"; readonly text: string }
  | ({ readonly kind: "field"; readonly encoding: "text" | "json-string" } & K1SourceSpan);
export type K1Slot = "command" | "detail" | "origin" | "tool" | "risk" | "factor" | "reason" | "sandbox" | "choices" | "kind" | "destination" | "error" | "plan";
export interface K1Line {
  readonly lineId: string;
  readonly tone: "plain" | "add" | "del" | "hunk" | "note";
  readonly parts: readonly K1Part[];
}
export interface K1Section {
  readonly slot: K1Slot;
  readonly lines: readonly K1Line[];
}
export interface K1Requirement {
  readonly requirementId: string;
  readonly lineIds: readonly string[];
  readonly spans: readonly K1SourceSpan[];
}
export interface K1ByteAtom extends K1SourceSpan {
  readonly domainId: string;
  readonly byteStart: number;
  readonly byteEnd: number;
}
export interface K1ByteDomain {
  readonly domainId: string;
  readonly kind: "shell-request-utf8" | "argv-element-utf8" | "file-input-utf8";
  readonly semanticPath: readonly (string | number)[];
  readonly totalBytes: number;
  readonly atoms: readonly K1ByteAtom[];
}
export type K1Problem = "missing-source" | "lost-boundary" | "invalid-redaction" | "projection-failed" | "missing-required-change" | "budget-exceeded" | "unsupported-transform" | "invalid-identity";
export interface K1SemanticIdentity {
  readonly authority: object;
  readonly revision: object;
  readonly origin: "local" | "background" | "remote";
  readonly semanticKind: "shell" | "argv" | "tool" | "plan" | "remote";
  readonly raw: unknown;
}
export interface K1DisplayInput {
  readonly fields: readonly K1FieldInput[];
  readonly sections: readonly K1Section[];
  readonly required: readonly K1Requirement[];
  readonly byteDomains: readonly K1ByteDomain[];
  readonly inheritedHidden: boolean;
  readonly problems: readonly K1Problem[];
}
export interface K1DisplayEnvelope {
  readonly version: "k1-display/v1";
  readonly status: "complete" | "blocked";
  readonly fields: readonly K1OriginalField[];
  readonly sections: readonly K1Section[];
  readonly required: readonly K1Requirement[];
  readonly byteDomains: readonly K1ByteDomain[];
  readonly hasHidden: boolean;
  readonly problems: readonly K1Problem[];
}
export interface K1DisplayCarrier {
  readonly decisionIdentity?: K1SemanticIdentity;
  readonly decisionDisplay?: K1DisplayEnvelope;
}
export type K1RedactField = (field: K1FieldInput) => readonly DecisionRedaction[];
export interface K1RenderedSpan extends K1SourceSpan {
  readonly atomId: string;
  readonly lineId: string;
  readonly displayStart: number;
  readonly displayEnd: number;
}
export interface K1RenderedSection {
  readonly text: string;
  readonly spans: readonly K1RenderedSpan[];
  readonly hasHidden: boolean;
  readonly complete: boolean;
  readonly summaryOnly: boolean;
}
export interface K1PaintFragment {
  readonly rowId: string;
  readonly lineId: string;
  readonly atomId: string;
  readonly atomDisplayStart: number;
  readonly atomDisplayEnd: number;
  readonly atomDisplayUnits: number;
  readonly source: K1SourceSpan;
}
export interface K1ReviewReceipt {
  readonly identity: K1SemanticIdentity;
  readonly envelope: K1DisplayEnvelope;
  readonly geometry: string;
  readonly painted: readonly K1PaintFragment[];
  readonly paintFits: boolean;
  readonly warningFits: boolean;
  readonly legendFits: boolean;
}

import { isDeepStrictEqual, types as utilTypes } from "node:util";
import { ownField } from "../own-fields.js";
import {
  DECISION_MARKER_LEGEND_WORDS_PENDING, hasHiddenDecisionText,
  layoutDecisionProjection, projectDecisionField, projectRedactedDecisionField
} from "./decision-surface-projection.js";
import { redactApprovalVisibleText } from "./sensitive-text-redaction.js";
import { credentialValueMustBeHidden, isCredentialKeyName } from "./credential-value.js";
import { hasHiddenApprovalText } from "./terminal-text-sanitizer.js";

/** In-process only. Never serialize these objects into logs, stores or transports. */
class InvalidDisplay extends Error {
  constructor(readonly problem: K1Problem) { super(problem); }
}
/** True when a display was refused because its content is past the display budget. */
export function isDisplayBudgetExceeded(error: unknown): boolean {
  return error instanceof InvalidDisplay && error.problem === "budget-exceeded";
}
function requireThat(condition: unknown, problem: K1Problem = "missing-source"): asserts condition {
  if (!condition) throw new InvalidDisplay(problem);
}
function problemOf(error: unknown, fallback: K1Problem): K1Problem {
  return error instanceof InvalidDisplay ? error.problem : fallback;
}
const MAX_NODES = 200_000;
const MAX_UNITS = 1_000_000;
const MAX_DEPTH = 128;
const problems = new Set<K1Problem>(["missing-source", "lost-boundary", "invalid-redaction", "projection-failed",
  "missing-required-change", "budget-exceeded", "unsupported-transform", "invalid-identity"]);
const slots = new Set<K1Slot>(["command", "detail", "origin", "tool", "risk", "factor", "reason", "sandbox",
  "choices", "kind", "destination", "error", "plan"]);

// Descriptor validation rejects executable shapes FIRST; actual values are always
// read with the canonical ownField helper. No accessor, Proxy trap or toJSON runs.
function dataField(value: object, key: PropertyKey, enumerable = true): unknown {
  requireThat(!utilTypes.isProxy(value));
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  requireThat(descriptor !== undefined && Object.hasOwn(descriptor, "value") && descriptor.enumerable === enumerable);
  return ownField(value, key);
}
function copyData(value: unknown, callbacks = false): unknown {
  let nodes = 0, units = 0;
  const ancestors = new Set<object>();
  const visit = (item: unknown, depth: number): unknown => {
    requireThat(++nodes <= MAX_NODES && depth <= MAX_DEPTH, "budget-exceeded");
    if (typeof item === "string") {
      units += item.length; requireThat(units <= MAX_UNITS, "budget-exceeded"); return item;
    }
    if (item === null || item === undefined || typeof item === "boolean") return item;
    if (typeof item === "number") { requireThat(Number.isFinite(item)); return item; }
    if (typeof item === "function") {
      requireThat(callbacks && !utilTypes.isProxy(item)); return item;
    }
    requireThat(typeof item === "object" && !utilTypes.isProxy(item));
    requireThat(!ancestors.has(item));
    const array = Array.isArray(item), prototype: unknown = Object.getPrototypeOf(item);
    requireThat(prototype === null || prototype === (array ? Array.prototype : Object.prototype));
    const keys = Reflect.ownKeys(item);
    requireThat(keys.every((key) => typeof key === "string"));
    ancestors.add(item);
    try {
      if (array) {
        const length = dataField(item, "length", false);
        requireThat(typeof length === "number" && Number.isSafeInteger(length) && length >= 0 && length <= MAX_NODES);
        requireThat(keys.length === length + 1);
        const result: unknown[] = [];
        for (let i = 0; i < length; i++) result.push(visit(dataField(item, String(i)), depth + 1));
        return Object.freeze(result);
      }
      const result = Object.create(null) as Record<string, unknown>;
      for (const key of keys) {
        requireThat(typeof key === "string");
        units += key.length; requireThat(units <= MAX_UNITS, "budget-exceeded");
        Object.defineProperty(result, key, { enumerable: true, value: visit(dataField(item, key), depth + 1) });
      }
      return Object.freeze(result);
    } finally { ancestors.delete(item); }
  };
  return visit(value, 0);
}
function integer(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0; }
function id(value: unknown): value is string { return typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(value); }
function pathValid(path: unknown): path is readonly (string | number)[] {
  return Array.isArray(path) && path.every((part) => typeof part === "string" || integer(part));
}
function atPath(raw: unknown, path: readonly (string | number)[]): unknown {
  let value = raw;
  for (const part of path) {
    requireThat(value !== null && typeof value === "object" && Object.hasOwn(value, part));
    value = dataField(value, part);
  }
  return value;
}
function scalarBoundary(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1), after = text.charCodeAt(offset);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}
function sourceSpanValid(span: K1SourceSpan, field: K1FieldInput): boolean {
  return span.fieldId === field.fieldId && integer(span.sourceStart) && integer(span.sourceEnd)
    && span.sourceStart <= span.sourceEnd && span.sourceEnd <= field.original.length
    && scalarBoundary(field.original, span.sourceStart) && scalarBoundary(field.original, span.sourceEnd);
}
function hiddenIn(raw: unknown): boolean {
  // Keep the old raw/decoded disclosure floor as well as the frozen CP-1 table.
  if (hasHiddenApprovalText(raw, true)) return true;
  const pending: unknown[] = [raw];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      if (hasHiddenDecisionText(value)) return true;
      try { if (hasHiddenDecisionText(decodeURIComponent(value))) return true; } catch { /* no decoded claim */ }
    } else if (value !== null && typeof value === "object") {
      for (const key of Object.keys(value)) {
        const item = ownField(value, key);
        if (key === "hasHiddenControlCharacters" && item === true) return true;
        pending.push(key, item);
      }
    }
  }
  return false;
}
interface IdentityState {
  readonly original: unknown;
  readonly snapshot: unknown;
  readonly hidden: boolean;
  valid: boolean;
  active: K1DisplayEnvelope | undefined;
}
interface AtomState {
  readonly span: K1RenderedSpan;
  readonly units: number;
}
type Interval = readonly [number, number];
interface ReviewState {
  readonly geometry: string;
  readonly coverage: Map<string, Interval[]>;
}
interface EnvelopeState {
  readonly identity: K1SemanticIdentity;
  readonly fields: ReadonlyMap<string, K1OriginalField>;
  readonly renders: Map<string, K1RenderedSection>;
  readonly atoms: Map<string, AtomState>;
  readonly plans: Map<string, readonly (readonly string[])[]>;
  readonly needsLegend: boolean;
  review: ReviewState | undefined;
  retired: boolean;
}
const identities = new WeakMap<object, IdentityState>();
const envelopes = new WeakMap<object, EnvelopeState>();
const renderedSections = new WeakSet<object>();
const reviewReceipts = new WeakSet<object>();
const renderedSources = new WeakMap<object, { readonly display: K1DisplayEnvelope; readonly atom: AtomState }>();
let nextAtom = 0;
function objectKey(value: unknown): value is object {
  return value !== null && (typeof value === "object" || typeof value === "function");
}
function identityState(identity: unknown): IdentityState | undefined {
  return objectKey(identity) ? identities.get(identity) : undefined;
}
function envelopeState(display: unknown): EnvelopeState | undefined {
  return objectKey(display) ? envelopes.get(display) : undefined;
}
function unchanged(identity: unknown): boolean {
  const state = identityState(identity);
  if (state === undefined || !state.valid) return false;
  try { if (!isDeepStrictEqual(copyData(state.original, true), state.snapshot)) state.valid = false; }
  catch { state.valid = false; }
  if (!state.valid) state.active = undefined;
  return state.valid;
}

export function createK1Identity(raw: unknown, semanticKind: K1SemanticIdentity["semanticKind"], origin: K1SemanticIdentity["origin"]): K1SemanticIdentity {
  requireThat(["shell", "argv", "tool", "plan", "remote"].includes(semanticKind)
    && ["local", "background", "remote"].includes(origin), "invalid-identity");
  const snapshot = copyData(raw, true);
  const identity: K1SemanticIdentity = Object.freeze({ authority: Object.freeze({}), revision: Object.freeze({}),
    origin, semanticKind, raw: snapshot });
  identities.set(identity, { original: raw, snapshot, hidden: hiddenIn(snapshot), valid: true, active: undefined });
  return identity;
}

/** Original-context union of error-safety.ts:85-120. Never call safeTuiText:
 * it strips/heuristically parses first, which would destroy the original map.
 * String-only policy output is deliberately ONE full-field atomic replacement.
 */
export function k1OriginalRedactions(field: K1FieldInput): readonly DecisionRedaction[] {
  const value = copyData(field) as K1FieldInput;
  requireThat(value !== null && typeof value === "object" && typeof value.original === "string", "invalid-redaction");
  requireThat(["text", "json-key", "json-value"].includes(value.role), "invalid-redaction");
  requireThat(value.originalKey === undefined || typeof value.originalKey === "string", "invalid-redaction");
  requireThat(value.forceMask === undefined || typeof value.forceMask === "boolean", "invalid-redaction");
  let replacement: string;
  if (value.forceMask === true || (value.role === "json-value" && value.originalKey !== undefined
    && isCredentialKeyName(value.originalKey) && credentialValueMustBeHidden(value.original))) {
    replacement = "[redacted]";
  } else {
    replacement = redactApprovalVisibleText(value.original);
  }
  if (value.original.length === 0 || replacement === value.original) return Object.freeze([]);
  return Object.freeze([Object.freeze({ start: 0, end: value.original.length, replacement: replacement || "[redacted]" })]);
}
function emptyInput(): K1DisplayInput {
  return { fields: [], sections: [], required: [], byteDomains: [], inheritedHidden: true, problems: [] };
}
function seal(identity: K1SemanticIdentity, fields: readonly K1OriginalField[], data: K1DisplayInput,
  found: ReadonlySet<K1Problem>, hidden: boolean): K1DisplayEnvelope {
  const display: K1DisplayEnvelope = Object.freeze({ version: "k1-display/v1", status: found.size === 0 ? "complete" : "blocked",
    fields: Object.freeze([...fields]), sections: data.sections, required: data.required, byteDomains: data.byteDomains,
    hasHidden: hidden, problems: Object.freeze([...found]) });
  const state: EnvelopeState = { identity, fields: new Map(fields.map((f) => [f.fieldId, f])),
    renders: new Map(), atoms: new Map(), plans: new Map(), review: undefined, retired: false,
    needsLegend: fields.some((f) => f.projection.tokens.some((t) => t.kind === "marker" || t.text.includes("\\"))) };
  envelopes.set(display, state);
  const owner = identityState(identity);
  if (owner !== undefined) {
    const previous = envelopeState(owner.active);
    if (previous !== undefined) { previous.review = undefined; previous.retired = true; }
    owner.active = display;
  }
  return display;
}
function blocked(identity: K1SemanticIdentity, problem: K1Problem): K1DisplayEnvelope {
  return seal(identity, [], copyData(emptyInput()) as K1DisplayInput, new Set([problem]), true);
}
function fieldInput(field: K1OriginalField): K1FieldInput {
  return { fieldId: field.fieldId, original: field.original, source: field.source, role: field.role,
    ...(field.originalKey !== undefined ? { originalKey: field.originalKey } : {}),
    ...(field.forceMask !== undefined ? { forceMask: field.forceMask } : {}) };
}
const projectionBoundaries = new WeakMap<DecisionProjection, ReadonlySet<number>>();
function atomicSpan(span: K1SourceSpan, fields: ReadonlyMap<string, K1OriginalField>): boolean {
  const field = fields.get(span.fieldId);
  if (field === undefined || !sourceSpanValid(span, field)) return false;
  let boundaries = projectionBoundaries.get(field.projection);
  if (boundaries === undefined) {
    const display = layoutDecisionProjection(field.projection, "verbatim");
    boundaries = new Set([0, field.original.length, ...display.spans.flatMap((atom) => [atom.sourceStart, atom.sourceEnd])]);
    projectionBoundaries.set(field.projection, boundaries);
  }
  return boundaries.has(span.sourceStart) && boundaries.has(span.sourceEnd);
}

export function buildK1Display(identity: K1SemanticIdentity, input: K1DisplayInput, redact: K1RedactField): K1DisplayEnvelope {
  if (!unchanged(identity)) return blocked(identity, "invalid-identity");
  let data: K1DisplayInput;
  try {
    data = copyData(input) as K1DisplayInput;
    requireThat(data !== null && typeof data === "object" && Array.isArray(data.fields) && Array.isArray(data.sections)
      && Array.isArray(data.required) && Array.isArray(data.byteDomains) && Array.isArray(data.problems)
      && typeof data.inheritedHidden === "boolean" && typeof redact === "function");
    requireThat(data.problems.every((p) => problems.has(p)));
  } catch (error) { return blocked(identity, problemOf(error, "missing-source")); }
  const found = new Set<K1Problem>(data.problems);
  if (identity.origin === "remote") found.add("lost-boundary");
  let hidden = identityState(identity)!.hidden || data.inheritedHidden;
  const fields = new Map<string, K1OriginalField>();
  const inputs = new Map<string, K1FieldInput>();
  for (const field of data.fields) {
    try {
      requireThat(field !== null && typeof field === "object" && typeof field.original === "string");
      hidden = hidden || hasHiddenDecisionText(field.original);
      // IDs are local ordinals, never external property names, file paths or hashes.
      requireThat(typeof field.fieldId === "string" && /^f[0-9]+$/.test(field.fieldId) && !inputs.has(field.fieldId));
      requireThat(["text", "json-key", "json-value"].includes(field.role));
      requireThat(field.originalKey === undefined || typeof field.originalKey === "string");
      requireThat(field.forceMask === undefined || typeof field.forceMask === "boolean");
      requireThat(field.source !== null && typeof field.source === "object");
      inputs.set(field.fieldId, field);
    } catch (error) { found.add(problemOf(error, "missing-source")); }
  }
  const visiting = new Set<string>();
  const construct = (fieldId: string): K1OriginalField | undefined => {
    if (fields.has(fieldId)) return fields.get(fieldId);
    const raw = inputs.get(fieldId);
    if (raw === undefined) { found.add("missing-source"); return undefined; }
    let field = raw;
    try {
      requireThat(!visiting.has(fieldId), "unsupported-transform"); visiting.add(fieldId);
      if (field.source.kind === "original") {
        requireThat(pathValid(field.source.path));
        const path = field.source.path;
        if (field.role === "json-key") {
          const key = path[path.length - 1];
          requireThat(typeof key === "string" && key === field.original);
          atPath(identity.raw, path);
        } else {
          requireThat(atPath(identity.raw, path) === field.original);
          if (field.role === "json-value") {
            const key = [...path].reverse().find((part) => typeof part === "string");
            requireThat(field.originalKey === undefined || field.originalKey === key);
            if (typeof key === "string") field = Object.freeze({ ...field, originalKey: key });
          }
        }
      } else if (field.source.kind === "lost-boundary") {
        requireThat(pathValid(field.source.receivedPath) && typeof field.source.reason === "string" && field.source.reason.length > 0);
        found.add("lost-boundary");
      } else if (field.source.kind === "derived") {
        requireThat(typeof field.source.operation === "string" && field.source.operation.length > 0
          && Array.isArray(field.source.parents) && field.source.parents.length > 0, "unsupported-transform");
        // Exact mapped slices/concatenation are verifiable here. Normalization and
        // other transforms need their producer's honest original maps, not a guess.
        const pieces: string[] = [];
        for (const parent of field.source.parents) {
          const original = construct(parent.fieldId);
          requireThat(original !== undefined && sourceSpanValid(parent, original), "missing-source");
          requireThat(original.redactions.length === 0, "unsupported-transform");
          pieces.push(original.original.slice(parent.sourceStart, parent.sourceEnd));
        }
        requireThat(pieces.join("") === field.original, "unsupported-transform");
        let boundary = 0;
        for (const piece of pieces) {
          boundary += piece.length;
          // Joining independent leaves must not manufacture a surrogate pair.
          requireThat(scalarBoundary(field.original, boundary), "unsupported-transform");
        }
      } else { throw new InvalidDisplay("missing-source"); }
    } catch (error) {
      found.add(problemOf(error, "missing-source"));
      // An invalid transform or context cannot expose an unmasked derived alias.
      return undefined;
    } finally { visiting.delete(fieldId); }
    try {
      const edits = copyData(redact(field)) as readonly DecisionRedaction[];
      requireThat(Array.isArray(edits), "invalid-redaction");
      // A caller's adapter cannot accidentally undo an explicit stronger mask.
      const effective = field.forceMask === true ? k1OriginalRedactions(field) : edits;
      const projection = effective.length === 0 ? projectDecisionField(fieldId, field.original)
        : projectRedactedDecisionField(fieldId, field.original, () => effective);
      hidden = hidden || projection.hasHidden;
      const original: K1OriginalField = Object.freeze({ ...field, redactions: effective, projection, hasHidden: projection.hasHidden });
      fields.set(fieldId, original); return original;
    } catch { found.add("invalid-redaction"); return undefined; }
  };
  for (const fieldId of inputs.keys()) construct(fieldId);
  const lineIds = new Set<string>(), sectionSlots = new Set<K1Slot>();
  const sections: K1Section[] = [], required: K1Requirement[] = [], byteDomains: K1ByteDomain[] = [];
  for (const section of data.sections) {
    try {
      requireThat(slots.has(section.slot) && !sectionSlots.has(section.slot) && Array.isArray(section.lines));
      sectionSlots.add(section.slot);
      for (const line of section.lines) {
        requireThat(id(line.lineId) && !lineIds.has(line.lineId) && Array.isArray(line.parts));
        requireThat(["plain", "add", "del", "hunk", "note"].includes(line.tone));
        lineIds.add(line.lineId);
        for (const part of line.parts) {
          if (part.kind === "literal") {
            requireThat(typeof part.text === "string" && !hasHiddenDecisionText(part.text), "projection-failed");
          } else {
            requireThat(part.kind === "field" && ["text", "json-string"].includes(part.encoding) && atomicSpan(part, fields));
          }
        }
      }
      sections.push(section);
    } catch (error) { found.add(problemOf(error, "missing-source")); }
  }
  const requirementIds = new Set<string>();
  for (const requirement of data.required) {
    try {
      requireThat(id(requirement.requirementId) && !requirementIds.has(requirement.requirementId)
        && Array.isArray(requirement.lineIds) && Array.isArray(requirement.spans), "missing-required-change");
      requirementIds.add(requirement.requirementId);
      requireThat(requirement.lineIds.length > 0 && requirement.spans.length > 0
        && requirement.spans.some((span: K1SourceSpan) => span.sourceStart < span.sourceEnd)
        && requirement.lineIds.every((line: string) => lineIds.has(line))
        && requirement.spans.every((span: K1SourceSpan) => atomicSpan(span, fields)), "missing-required-change");
      required.push(requirement);
    } catch { found.add("missing-required-change"); }
  }
  // A missing requirement inventory is not a complete decision.
  if (required.length === 0) found.add("missing-required-change");
  const domainIds = new Set<string>();
  for (const domain of data.byteDomains) {
    try {
      requireThat(id(domain.domainId) && !domainIds.has(domain.domainId) && pathValid(domain.semanticPath)
        && ["shell-request-utf8", "argv-element-utf8", "file-input-utf8"].includes(domain.kind));
      domainIds.add(domain.domainId);
      const raw = atPath(identity.raw, domain.semanticPath);
      requireThat(typeof raw === "string" && integer(domain.totalBytes) && domain.totalBytes === Buffer.byteLength(raw)
        && Array.isArray(domain.atoms));
      const byteOffsets = new Map<number, number>([[0, 0]]);
      let units = 0, bytes = 0;
      for (const scalar of raw) {
        units += scalar.length; bytes += Buffer.byteLength(scalar); byteOffsets.set(units, bytes);
      }
      let cursor = 0;
      for (const atom of domain.atoms) {
        const field = fields.get(atom.fieldId);
        requireThat(field !== undefined && field.source.kind === "original" && field.role !== "json-key"
          && isDeepStrictEqual(field.source.path, domain.semanticPath) && sourceSpanValid(atom, field));
        requireThat(atom.sourceStart < atom.sourceEnd && atom.domainId === domain.domainId
          && integer(atom.byteStart) && integer(atom.byteEnd) && atom.byteStart === cursor
          && atom.byteStart === byteOffsets.get(atom.sourceStart)
          && atom.byteEnd === byteOffsets.get(atom.sourceEnd));
        cursor = atom.byteEnd;
      }
      requireThat(cursor === domain.totalBytes); byteDomains.push(domain);
    } catch (error) { found.add(problemOf(error, "missing-source")); }
  }
  const safe = Object.freeze({ fields: data.fields, sections: Object.freeze(sections), required: Object.freeze(required),
    byteDomains: Object.freeze(byteDomains), inheritedHidden: data.inheritedHidden, problems: data.problems });
  return seal(identity, [...fields.values()], safe, found, hidden);
}

export function isK1DisplayFor(identity: unknown, display: unknown): boolean {
  return identityState(identity) !== undefined && envelopeState(display)?.identity === identity;
}

export function extendK1Display(identity: K1SemanticIdentity, baseIdentity: K1SemanticIdentity, base: K1DisplayEnvelope,
  addition: K1DisplayInput, redact: K1RedactField): K1DisplayEnvelope {
  if (identity === baseIdentity || !isK1DisplayFor(baseIdentity, base) || !unchanged(identity) || !unchanged(baseIdentity)) {
    return blocked(identity, "invalid-identity");
  }
  const baseState = envelopeState(base)!;
  baseState.review = undefined; baseState.retired = true;
  const authority = { local: 0, background: 1, remote: 2 } as const;
  if (authority[identity.origin] < authority[baseIdentity.origin] || identity.semanticKind !== baseIdentity.semanticKind) {
    return blocked(identity, "invalid-identity");
  }
  try {
    const extra = copyData(addition) as K1DisplayInput;
    requireThat(Array.isArray(extra.fields) && Array.isArray(extra.sections) && Array.isArray(extra.required)
      && Array.isArray(extra.byteDomains) && Array.isArray(extra.problems) && typeof extra.inheritedHidden === "boolean");
    const usedFields = new Set(base.fields.map((field) => field.fieldId));
    const fieldIds = new Map<string, string>();
    const fresh = (used: Set<string>, prefix: string): string => {
      let ordinal = used.size; while (used.has(`${prefix}${ordinal}`)) ordinal++;
      const result = `${prefix}${ordinal}`; used.add(result); return result;
    };
    for (const field of extra.fields) {
      requireThat(!fieldIds.has(field.fieldId)); fieldIds.set(field.fieldId, fresh(usedFields, "f"));
    }
    const remap = (span: K1SourceSpan): K1SourceSpan => {
      const fieldId = fieldIds.get(span.fieldId); requireThat(fieldId !== undefined);
      return { fieldId, sourceStart: span.sourceStart, sourceEnd: span.sourceEnd };
    };
    const usedLines = new Set(base.sections.flatMap((section) => section.lines.map((line) => line.lineId)));
    const lineIds = new Map<string, string>();
    for (const section of extra.sections) for (const line of section.lines) {
      requireThat(!lineIds.has(line.lineId)); lineIds.set(line.lineId, fresh(usedLines, "l"));
    }
    const sections: K1Section[] = base.sections.map((section) => ({ ...section, lines: [...section.lines] }));
    for (const section of extra.sections) {
      const lines = section.lines.map((line: K1Line): K1Line => ({ ...line, lineId: lineIds.get(line.lineId)!,
        parts: line.parts.map((part: K1Part): K1Part => part.kind === "literal" ? part : { ...part, ...remap(part) }) }));
      const existing = sections.findIndex((value) => value.slot === section.slot);
      if (existing < 0) sections.push({ slot: section.slot, lines });
      else sections[existing] = { slot: section.slot, lines: [...sections[existing]!.lines, ...lines] };
    }
    const usedRequirements = new Set(base.required.map((item) => item.requirementId));
    const usedDomains = new Set(base.byteDomains.map((item) => item.domainId));
    const savedRedactions = new Map(base.fields.map((field) => [field.fieldId, field.redactions]));
    return buildK1Display(identity, {
      fields: [...base.fields.map(fieldInput), ...extra.fields.map((field): K1FieldInput => ({ ...field,
        fieldId: fieldIds.get(field.fieldId)!, source: field.source.kind === "derived"
          ? { ...field.source, parents: field.source.parents.map(remap) } : field.source }))],
      sections, required: [...base.required, ...extra.required.map((item): K1Requirement => ({
        requirementId: fresh(usedRequirements, "r"), lineIds: item.lineIds.map((line: string) => {
          const mapped = lineIds.get(line); requireThat(mapped !== undefined, "missing-required-change"); return mapped;
        }), spans: item.spans.map(remap)
      }))],
      byteDomains: [...base.byteDomains, ...extra.byteDomains.map((domain): K1ByteDomain => {
        const domainId = fresh(usedDomains, "d");
        return { ...domain, domainId, atoms: domain.atoms.map((atom: K1ByteAtom) => ({ ...atom, ...remap(atom), domainId })) };
      })],
      inheritedHidden: base.hasHidden || extra.inheritedHidden, problems: [...base.problems, ...extra.problems]
    }, (field) => savedRedactions.get(field.fieldId) ?? redact(field));
  } catch (error) { return blocked(identity, problemOf(error, "missing-source")); }
}

/** Explicit non-authoritative folding. Original-to-summary positions are retained
 * for explanation, but these new span objects are NEVER registered paint atoms.
 */
function summarize(full: K1RenderedSection): K1RenderedSection {
  const offsets = [0]; let text = "", whitespace = false;
  for (const unit of full.text.split("")) {
    if (/\s/u.test(unit)) {
      if (!whitespace) text += " "; whitespace = true;
    } else { text += unit; whitespace = false; }
    offsets.push(text.length);
  }
  const leading = text.startsWith(" ") ? 1 : 0;
  const trimmed = text.trim();
  const position = (offset: number): number => Math.max(0, Math.min(trimmed.length, offsets[offset]! - leading));
  const summary: K1RenderedSection = Object.freeze({ text: trimmed, hasHidden: full.hasHidden, complete: false, summaryOnly: true,
    spans: Object.freeze(full.spans.map((span) => Object.freeze({ ...span,
      displayStart: position(span.displayStart), displayEnd: position(span.displayEnd) }))) });
  renderedSections.add(summary); return summary;
}

export function renderK1Section(display: K1DisplayEnvelope, slot: K1Slot, layout: DecisionLayout, summary?: "single-line"): K1RenderedSection {
  const state = envelopeState(display);
  requireThat(state !== undefined && slots.has(slot) && (layout === "verbatim" || layout === "preview")
    && (summary === undefined || summary === "single-line"));
  const key = `${slot}/${layout}/${summary ?? "full"}`;
  const cached = state.renders.get(key); if (cached !== undefined) return cached;
  if (summary !== undefined) {
    const result = summarize(renderK1Section(display, slot, layout)); state.renders.set(key, result); return result;
  }
  const section = display.sections.find((section) => section.slot === slot);
  const spans: K1RenderedSpan[] = [], chunks: string[] = [];
  let units = 0, complete = section !== undefined;
  const append = (text: string): void => { chunks.push(text); units += text.length; requireThat(units <= MAX_UNITS * 12, "budget-exceeded"); };
  const linePlans = new Map<string, string[]>();
  try {
    for (const [lineIndex, line] of (section?.lines ?? []).entries()) {
      if (lineIndex > 0) append("\n");
      const plan: string[] = []; linePlans.set(line.lineId, plan);
      for (const part of line.parts) {
        if (part.kind === "literal") { append(part.text); continue; }
        const field = state.fields.get(part.fieldId);
        requireThat(field !== undefined && atomicSpan(part, state.fields));
        const laid = layoutDecisionProjection(field.projection, layout);
        if (part.encoding === "json-string") append('"');
        for (const atom of laid.spans) {
          if (atom.sourceEnd <= part.sourceStart || atom.sourceStart >= part.sourceEnd) continue;
          requireThat(atom.sourceStart >= part.sourceStart && atom.sourceEnd <= part.sourceEnd);
          const raw = laid.text.slice(atom.displayStart, atom.displayEnd);
          const text = part.encoding === "json-string" ? JSON.stringify(raw).slice(1, -1) : raw;
          const atomId = `a${++nextAtom}`;
          const span: K1RenderedSpan = Object.freeze({ atomId, lineId: line.lineId, fieldId: part.fieldId,
            sourceStart: atom.sourceStart, sourceEnd: atom.sourceEnd, displayStart: units, displayEnd: units + text.length });
          append(text); spans.push(span); plan.push(atomId);
        }
        if (part.encoding === "json-string") append('"');
      }
    }
  } catch { complete = false; }
  // A failed render never returns an apparently reviewable prefix.
  const rendered: K1RenderedSection = Object.freeze({ text: complete ? chunks.join("") : "",
    spans: Object.freeze(complete ? spans : []), hasHidden: display.hasHidden, complete, summaryOnly: false });
  renderedSections.add(rendered); state.renders.set(key, rendered);
  if (complete) {
    for (const span of spans) {
      const atom = { span, units: span.displayEnd - span.displayStart };
      state.atoms.set(span.atomId, atom); renderedSources.set(span, { display, atom });
    }
    for (const [line, plan] of linePlans) state.plans.set(line, [...(state.plans.get(line) ?? []), Object.freeze(plan)]);
  }
  return rendered;
}
function union(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Interval[] = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && interval[0] <= last[1]) merged[merged.length - 1] = [last[0], Math.max(last[1], interval[1])];
    else merged.push(interval);
  }
  return merged;
}
function covers(intervals: readonly Interval[], start: number, end: number): boolean {
  return start === end || union(intervals).some(([a, b]) => a <= start && b >= end);
}
function paintCoverage(display: K1DisplayEnvelope, painted: readonly K1PaintFragment[]): Map<string, Interval[]> | undefined {
  try {
    requireThat(Array.isArray(painted) && !utilTypes.isProxy(painted));
    const length = dataField(painted, "length", false);
    requireThat(integer(length) && length <= MAX_NODES && Reflect.ownKeys(painted).length === length + 1);
    const coverage = new Map<string, Interval[]>();
    for (let index = 0; index < length; index++) {
      const fragment = dataField(painted, String(index));
      requireThat(objectKey(fragment) && !utilTypes.isProxy(fragment));
      const source = dataField(fragment, "source");
      const mapped = objectKey(source) ? renderedSources.get(source) : undefined;
      requireThat(mapped !== undefined && mapped.display === display);
      const { atom } = mapped;
      const rowId = dataField(fragment, "rowId"), lineId = dataField(fragment, "lineId"), atomId = dataField(fragment, "atomId");
      const start = dataField(fragment, "atomDisplayStart"), end = dataField(fragment, "atomDisplayEnd");
      requireThat(typeof rowId === "string" && rowId.length > 0 && rowId.length <= 256 && lineId === atom.span.lineId
        && atomId === atom.span.atomId && dataField(fragment, "atomDisplayUnits") === atom.units
        && integer(start) && integer(end) && start < end && end <= atom.units);
      coverage.set(atom.span.atomId, [...(coverage.get(atom.span.atomId) ?? []), [start, end]]);
    }
    return coverage;
  } catch { return undefined; }
}
function completed(state: EnvelopeState, coverage: ReadonlyMap<string, readonly Interval[]>): K1RenderedSpan[] {
  const result: K1RenderedSpan[] = [];
  for (const [id, intervals] of coverage) {
    const atom = state.atoms.get(id);
    if (atom !== undefined && covers(intervals, 0, atom.units)) result.push(atom.span);
  }
  return result;
}
export function k1ReviewedBytes(display: K1DisplayEnvelope, domainId: string, painted: readonly K1PaintFragment[]): { readonly shownBytes: number; readonly totalBytes: number } {
  const state = envelopeState(display); requireThat(state !== undefined);
  const domain = display.byteDomains.find((domain) => domain.domainId === domainId); requireThat(domain !== undefined);
  const coverage = paintCoverage(display, painted);
  if (coverage === undefined) return Object.freeze({ shownBytes: 0, totalBytes: domain.totalBytes });
  const byField = new Map<string, Interval[]>(), intervals: Interval[] = [];
  for (const span of completed(state, coverage)) {
    const list = byField.get(span.fieldId) ?? [];
    list.push([span.sourceStart, span.sourceEnd]); byField.set(span.fieldId, list);
  }
  for (const [field, spans] of byField) byField.set(field, union(spans));
  for (const atom of domain.atoms) {
    const ranges = byField.get(atom.fieldId) ?? [];
    // Binary search the already-unioned source intervals; no per-byte full scan.
    let low = 0, high = ranges.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (ranges[middle]![0] <= atom.sourceStart) low = middle + 1;
      else high = middle;
    }
    const covered = ranges[low - 1];
    if (covered !== undefined && covered[1] >= atom.sourceEnd) intervals.push([atom.byteStart, atom.byteEnd]);
  }
  return Object.freeze({ shownBytes: union(intervals).reduce((total, [start, end]) => total + end - start, 0), totalBytes: domain.totalBytes });
}

/** Only trusted renderer integration calls this AFTER committed visible paint.
 * Fit booleans are renderer attestations, never measurements of a string. Geometry
 * is its full viewport/body revision key; a failed or changed frame resets review.
 */
export function recordK1Review(receipt: K1ReviewReceipt): void {
  let state: EnvelopeState | undefined;
  try {
    requireThat(objectKey(receipt) && !utilTypes.isProxy(receipt));
    const display = dataField(receipt, "envelope"), identity = dataField(receipt, "identity");
    state = envelopeState(display);
    requireThat(state !== undefined);
    requireThat(!reviewReceipts.has(receipt));
    reviewReceipts.add(receipt);
    // Even a malformed new paint for this envelope revokes its older allowing frame.
    requireThat(isK1DisplayFor(identity, display) && unchanged(identity) && !state.retired);
    const geometry = dataField(receipt, "geometry");
    requireThat(typeof geometry === "string" && geometry.trim().length > 0 && geometry.length <= 1024
      && !hasHiddenDecisionText(geometry) && dataField(receipt, "paintFits") === true
      && dataField(receipt, "warningFits") === true && dataField(receipt, "legendFits") === true);
    const coverage = paintCoverage(display as K1DisplayEnvelope, dataField(receipt, "painted") as readonly K1PaintFragment[]);
    requireThat(coverage !== undefined);
    if (state.review?.geometry !== geometry) state.review = { geometry, coverage: new Map() };
    const review = state.review;
    requireThat(review !== undefined);
    for (const [id, intervals] of coverage) review.coverage.set(id, union([...(review.coverage.get(id) ?? []), ...intervals]));
  } catch { if (state !== undefined) state.review = undefined; }
}
export function k1GrantReady(identity: K1SemanticIdentity, display: K1DisplayEnvelope): boolean {
  const state = envelopeState(display), owner = identityState(identity);
  if (!isK1DisplayFor(identity, display) || !unchanged(identity) || state === undefined || owner?.active !== display
    || state.retired || display.status !== "complete" || display.problems.length > 0 || state.review === undefined) return false;
  if (state.needsLegend && DECISION_MARKER_LEGEND_WORDS_PENDING === null) return false;
  const painted = completed(state, state.review.coverage), atomIds = new Set(painted.map((span) => span.atomId));
  for (const requirement of display.required) {
    for (const lineId of requirement.lineIds) {
      const plans = state.plans.get(lineId);
      if (plans === undefined || !plans.some((plan) => plan.length > 0 && plan.every((atom) => atomIds.has(atom)))) return false;
    }
    for (const span of requirement.spans) {
      if (!covers(painted.filter((s) => s.fieldId === span.fieldId).map((s) => [s.sourceStart, s.sourceEnd]), span.sourceStart, span.sourceEnd)) return false;
    }
  }
  return display.required.length > 0;
}
