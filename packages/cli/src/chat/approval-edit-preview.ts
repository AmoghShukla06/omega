import { applyFileEdits, applyFileEditsForReview, structuredUnifiedDiff, unifiedDiff,
  type CoreDiffReview, type CoreReviewSpan, type CoreReviewRow, type FileEditRequest, type JsonObject } from "@omega/core";
import { isDeepStrictEqual, types as utilTypes } from "node:util";
import { ownField } from "../own-fields.js";
import { DecisionProjectionError, layoutDecisionProjection, projectRedactedDecisionField } from "./decision-surface-projection.js";
import { buildK1Display, isDisplayBudgetExceeded, k1OriginalRedactions, type K1DisplayEnvelope, type K1SemanticIdentity,
  type K1FieldInput, type K1SourceSpan, type K1Part, type K1ByteDomain, type K1Line,
  type K1Requirement, type K1Problem } from "./decision-surface-envelope.js";
import { countAddedRedactionSpans, sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

/**
 * F4 — what a person approves when Omega wants to change a file: the CHANGE, as a diff.
 *
 * `edit_file` used to reach the generic tool gate, which printed
 * `Edit file (edit_file) path="util.ts" oldString="function add(a, b) {…" newString="…"` with each
 * string clipped at 80 characters — a reviewer could not see where the edit lands, what the lines
 * around it are, or even the whole replacement. And `file_write`'s TUI card said only `write <path>`:
 * its diff was printed into a buffer the TUI never shows, so writes were approved blind.
 *
 * Both now carry a compact unified diff (hunks + 3 context lines, no git headers) computed against
 * the file as it stands. The card clips it to what fits and says how much more there is; the line-mode
 * gate prints it whole up to {@link APPROVAL_PREVIEW_MAX_LINES}.
 */

/** The most diff lines a preview carries. The TUI card shows fewer and says how many it hid. */
export const APPROVAL_PREVIEW_MAX_LINES = 80;

/** Git's file headers say nothing a reviewer needs on a card that already names the file. */
const DIFF_HEADER = /^(?:diff --git |new file mode |deleted file mode |index |--- |\+\+\+ )/u;

/** One display-safe line: no escape sequences or control bytes from the file, tabs as two spaces. */
function displayLine(line: string): string {
  return sanitizeExternalTerminalText(line).replace(/\t/g, "  ");
}

function capLines(lines: readonly string[], maxLines: number): string {
  if (lines.length <= maxLines) {
    return lines.join("\n");
  }
  const shown = lines.slice(0, Math.max(1, maxLines - 1));
  return [...shown, `… +${lines.length - shown.length} more diff lines`].join("\n");
}

/** Strip the git headers from a unified diff and cap it. `""` in, `""` out. */
export function compactUnifiedDiff(diff: string, maxLines = APPROVAL_PREVIEW_MAX_LINES): string {
  if (diff.length === 0) {
    return "";
  }
  const body = diff.split("\n").filter((line) => !DIFF_HEADER.test(line)).map(displayLine);
  return capLines(body, maxLines);
}

/**
 * The edit batch exactly as `edit_file` reads it (core `readEditBatch`, which is not exported): a
 * NON-EMPTY `edits` array wins, otherwise the single `oldString`/`newString` pair. `undefined` when the
 * arguments carry no usable edit — the tool will reject that call itself.
 */
export function editRequestsFromArguments(args: JsonObject): FileEditRequest[] | undefined {
  const raw = ownField(args, "edits");
  if (Array.isArray(raw) && raw.length > 0) {
    const edits: FileEditRequest[] = [];
    for (let index = 0; index < raw.length; index += 1) {
      const entry = ownField(raw, index);
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        return undefined;
      }
      const item = entry as JsonObject;
      const oldString = ownField(item, "oldString");
      const newString = ownField(item, "newString");
      if (typeof oldString !== "string" || oldString.length === 0 || typeof newString !== "string") {
        return undefined;
      }
      edits.push({
        oldString,
        newString,
        ...(ownField(item, "replaceAll") === true ? { replaceAll: true } : {})
      });
    }
    return edits;
  }
  const oldString = ownField(args, "oldString");
  const newString = ownField(args, "newString");
  if (typeof oldString !== "string" || oldString.length === 0 || typeof newString !== "string") {
    return undefined;
  }
  return [{
    oldString,
    newString,
    ...(ownField(args, "replaceAll") === true ? { replaceAll: true } : {})
  }];
}

/**
 * The replacement strings as -/+ lines. Used when there is no file to diff against (it is missing, the
 * edit does not match it, or it is too large to diff cheaply): still the change itself, never a dump.
 */
function literalEditLines(edits: readonly FileEditRequest[]): string[] {
  const lines: string[] = [];
  edits.forEach((edit, index) => {
    if (edits.length > 1) {
      lines.push(`@@ edit ${index + 1} of ${edits.length}${edit.replaceAll === true ? " · every occurrence" : ""} @@`);
    } else if (edit.replaceAll === true) {
      lines.push("@@ every occurrence @@");
    }
    for (const line of edit.oldString.split("\n")) lines.push(`-${displayLine(line)}`);
    for (const line of edit.newString.split("\n")) lines.push(`+${displayLine(line)}`);
  });
  return lines;
}

/**
 * The reviewable body for an `edit_file` approval. With the file in hand the edit is applied IN MEMORY
 * (the same all-or-nothing matcher the tool uses) and shown as a unified diff; an edit that will not
 * apply says so first — approving it only lets the tool report the mismatch — and then shows the
 * literal change.
 */
export function editApprovalPreview(
  path: string,
  current: string | undefined,
  args: JsonObject,
  maxLines = APPROVAL_PREVIEW_MAX_LINES
): string {
  const edits = editRequestsFromArguments(args);
  if (edits === undefined) {
    return "! this call carries no oldString/newString edit — the tool will reject it";
  }
  if (current === undefined) {
    return capLines([`! ${displayLine(path) || "the file"} could not be read — the tool will report it`, ...literalEditLines(edits)], maxLines);
  }
  const outcome = applyFileEdits(current, edits);
  if (!outcome.ok) {
    const reason = displayLine(outcome.error.split("\n")[0] ?? "");
    return capLines([`! this edit does not match the file as it stands (${reason})`, ...literalEditLines(edits)], maxLines);
  }
  const diff = compactUnifiedDiff(unifiedDiff(path, current, outcome.updated), maxLines);
  return diff.length > 0 ? diff : capLines(literalEditLines(edits), maxLines);
}

export interface WriteApprovalPreviewResult {
  readonly text: string;
  readonly maskedSpanCount: number;
}

/**
 * The reviewable body for a `file_write` approval together with the number of sensitive spans
 * masked while building it: a unified diff against the current file, or — for a new file — its
 * lines, headed by the line count so a long file is never mistaken for a short one.
 */
export function writeApprovalPreviewWithCount(
  path: string,
  current: string | undefined,
  proposed: string,
  maxLines = APPROVAL_PREVIEW_MAX_LINES
): WriteApprovalPreviewResult {
  if (current === undefined) {
    // K1-M1 compatibility display: project the entire original before any split.
    // This string remains non-authoritative; K1 grants use the mapped builder.
    const count = proposed.length === 0 ? 0 : proposed.replace(/\n$/u, "").split("\n").length;
    const lineCount = `${count} line${count === 1 ? "" : "s"}`;
    let shown: string;
    let maskedSpanCount: number;
    try {
      const redactions = k1OriginalRedactions(k1Field("f0", proposed, ["proposed"]));
      maskedSpanCount = redactions.reduce(
        (sum, redaction) => sum + Math.max(1, countAddedRedactionSpans(proposed, redaction.replacement)),
        0
      );
      const projection = projectRedactedDecisionField("f0", proposed, () => redactions);
      shown = layoutDecisionProjection(projection, "preview").text;
    } catch (error) {
      // Past the display budget the content cannot be shown, so the card offers only deny.
      if (error instanceof DecisionProjectionError || isDisplayBudgetExceeded(error)) {
        return { text: `@@ new file · ${lineCount} (too large to show here) @@`, maskedSpanCount: 0 };
      }
      throw error;
    }
    const lines = shown.length === 0 ? [] : shown.replace(/\n$/u, "").split("\n");
    return {
      text: capLines([`@@ new file · ${lineCount} @@`, ...lines.map((line) => `+${line}`)], maxLines),
      maskedSpanCount
    };
  }
  if (current === proposed) {
    return {
      text: "@@ no change — the content is identical to the file @@",
      maskedSpanCount: 0
    };
  }
  const diff = compactUnifiedDiff(unifiedDiff(path, current, proposed), maxLines);
  // Past the diff budget (≈1000×1000 lines) unifiedDiff returns "": say so rather than dump the file. That line is
  // not a review, so the card never unlocks a grant for it (REG2-001), whatever maxLines asked for.
  return {
    text: diff.length > 0
      ? diff
      : `@@ rewrites the file · ${current.split("\n").length} → ${proposed.split("\n").length} lines (too large to diff here) @@`,
    maskedSpanCount: 0
  };
}

/**
 * The reviewable body for a `file_write` approval: a unified diff against the current file, or — for a
 * new file — its lines, headed by the line count so a long file is never mistaken for a short one.
 */
export function writeApprovalPreview(
  path: string,
  current: string | undefined,
  proposed: string,
  maxLines = APPROVAL_PREVIEW_MAX_LINES
): string {
  return writeApprovalPreviewWithCount(path, current, proposed, maxLines).text;
}

/** The previews above that stand in for a change too large to show. They are not a review, so no card approves on one. */
const UNREVIEWABLE_PREVIEW = /^@@ (?:rewrites the file · \d+ → \d+ lines \(too large to diff here\)|new file · \d+ lines? \(too large to show here\)) @@$/u;
export function isUnreviewableApprovalPreview(detail: string | undefined): boolean {
  return detail !== undefined && UNREVIEWABLE_PREVIEW.test(detail);
}

// K1 producers use an identity whose raw snapshot contains { path, current,
// proposed } for writes or { path, current, args } for edits. These are original
// execution inputs, not compatibility preview strings. A differently shaped or
// changed snapshot fails source validation; callers must not rebuild it from UI.
// The write producer also checks its current argument against the snapshot
// before choosing the absent-file branch (see buildK1WritePreview).
function k1Field(fieldId: string, original: string, path: readonly (string | number)[]): K1FieldInput {
  return { fieldId, original, source: { kind: "original", path }, role: "text" };
}
function k1Span(field: K1FieldInput): K1SourceSpan {
  return { fieldId: field.fieldId, sourceStart: 0, sourceEnd: field.original.length };
}
function k1Part(span: K1SourceSpan, encoding: "text" | "json-string" = "text"): K1Part {
  return { kind: "field", encoding, ...span };
}
function k1InputBytes(fields: readonly K1FieldInput[]): K1ByteDomain[] {
  return fields.flatMap((field, index) => {
    if (field.source.kind !== "original" || field.role === "json-key") return [];
    const domainId = `d${index}`;
    let units = 0, bytes = 0;
    const atoms: K1ByteDomain["atoms"][number][] = [];
    for (const scalar of field.original) {
      const end = units + scalar.length, byteEnd = bytes + Buffer.byteLength(scalar);
      atoms.push({ domainId, fieldId: field.fieldId, sourceStart: units, sourceEnd: end, byteStart: bytes, byteEnd });
      units = end; bytes = byteEnd;
    }
    return [{ domainId, kind: "file-input-utf8" as const, semanticPath: field.source.path, totalBytes: bytes, atoms }];
  });
}

/** The full document is retained. Caps belong only to compatibility/direct views. */
function k1ReviewDisplay(identity: K1SemanticIdentity, fields: K1FieldInput[], pathField: K1FieldInput,
  review: CoreDiffReview, problems: K1Problem[] = []): K1DisplayEnvelope {
  const pathSpan = k1Span(pathField);
  const command: K1Line = { lineId: "path", tone: "plain", parts: [k1Part(pathSpan)] };
  const lines: K1Line[] = [];
  const required: K1Requirement[] = [{ requirementId: "path", lineIds: ["path"], spans: [pathSpan] }];
  if (review.status === "unavailable") {
    problems.push(review.reason === "budget" ? "budget-exceeded"
      : review.reason === "unrepresented-change" ? "missing-required-change" : "missing-source");
  } else {
    const map = (span: CoreReviewSpan): K1SourceSpan => ({ fieldId: span.fieldId, sourceStart: span.start, sourceEnd: span.end });
    for (const row of review.document.rows) {
      const parts: K1Part[] = row.parts.map((part) => part.kind === "literal" ? part
        : k1Part(map(part.span), part.quote === "json" ? "json-string" : "text"));
      const spans = row.parts.flatMap((part) => part.kind === "source" ? [map(part.span)] : []);
      // A literal-only required header needs a real source occurrence on its
      // painted row. Show the actual path there, rather than fabricate a field
      // from generated hunk text or pretend literal chrome owns source units.
      if (row.required && !spans.some((span) => span.sourceEnd > span.sourceStart)) {
        parts.push({ kind: "literal", text: " " }, k1Part(pathSpan));
        spans.push(pathSpan);
      }
      const tone: K1Line["tone"] = row.kind === "add" || row.kind === "del" ? row.kind
        : row.kind === "hunk" ? "hunk" : row.kind === "diagnostic" ? "note" : "plain";
      lines.push({ lineId: row.rowId, tone, parts });
      if (row.required) required.push({ requirementId: `row_${row.rowId}`, lineIds: [row.rowId], spans });
    }
    // Preserve the independent inventory as well as every required row. A span
    // absent from the actual recipes is not silently dropped from the review.
    for (const [index, span] of review.document.required.entries()) {
      const covering = review.document.rows.filter((row) => row.parts.some((part) => part.kind === "source"
        && part.span.fieldId === span.fieldId && part.span.start <= span.start && part.span.end >= span.end));
      if (span.end > span.start) required.push({ requirementId: `source_${index}`,
        lineIds: covering.map((row) => row.rowId), spans: [map(span)] });
    }
    if (review.status === "unchanged" && lines.length === 0) {
      lines.push({ lineId: "unchanged", tone: "note", parts: [
        { kind: "literal", text: "@@ no change — the content is identical to the file @@ " }, k1Part(pathSpan)
      ] });
      required.push({ requirementId: "unchanged", lineIds: ["unchanged"], spans: [pathSpan] });
    }
  }
  return buildK1Display(identity, { fields, sections: [{ slot: "command", lines: [command] }, { slot: "detail", lines }],
    required, byteDomains: k1InputBytes(fields), inheritedHidden: false, problems }, k1OriginalRedactions);
}

const UNVERIFIED_CURRENT: unique symbol = Symbol("unverified-current");
/**
 * The current file value the identity snapshot binds: a string, `undefined` when
 * the snapshot binds no current file (no own `current`, or own `current` set to
 * undefined), or UNVERIFIED_CURRENT for any other shape. Data descriptors only;
 * no accessor, Proxy trap or prototype field is consulted.
 */
function k1SnapshotCurrent(identity: K1SemanticIdentity): string | undefined | typeof UNVERIFIED_CURRENT {
  try {
    if (utilTypes.isProxy(identity)) return UNVERIFIED_CURRENT;
    const rawDescriptor = Object.getOwnPropertyDescriptor(identity, "raw");
    if (rawDescriptor === undefined || !Object.hasOwn(rawDescriptor, "value")) return UNVERIFIED_CURRENT;
    const raw: unknown = ownField(identity, "raw");
    if (raw === null || typeof raw !== "object" || Array.isArray(raw) || utilTypes.isProxy(raw)) return UNVERIFIED_CURRENT;
    const descriptor = Object.getOwnPropertyDescriptor(raw, "current");
    if (descriptor === undefined) return undefined;
    if (!Object.hasOwn(descriptor, "value")) return UNVERIFIED_CURRENT;
    const value: unknown = ownField(raw, "current");
    return typeof value === "string" || value === undefined ? value : UNVERIFIED_CURRENT;
  } catch {
    return UNVERIFIED_CURRENT;
  }
}

export function buildK1WritePreview(identity: K1SemanticIdentity, path: string, current: string | undefined,
  proposed: string): K1DisplayEnvelope {
  // The supplied current must be exactly the bound snapshot value. Undefined
  // stands only for a snapshot that binds no current file; it never erases a
  // bound original (including an empty or unreadable one) into a new-file review.
  const bound = k1SnapshotCurrent(identity);
  if (bound === UNVERIFIED_CURRENT || bound !== current) {
    const pathField = k1Field("f0", path, ["path"]);
    return k1ReviewDisplay(identity, [pathField], pathField,
      { status: "unavailable", reason: "source-map", sources: [] }, ["missing-source"]);
  }
  const fields: K1FieldInput[] = [k1Field("f0", path, ["path"]),
    current === undefined ? { fieldId: "f1", original: "", role: "text",
      source: { kind: "derived", operation: "absent-file-empty-input", parents: [{ fieldId: "f0", sourceStart: 0, sourceEnd: 0 }] } }
      : k1Field("f1", current, ["current"]),
    k1Field("f2", proposed, ["proposed"])];
  return k1ReviewDisplay(identity, fields, fields[0]!, structuredUnifiedDiff(path, current ?? "", proposed));
}

/** Only data-only JSON is allowed across the argument boundary, before any matcher runs. */
function k1DataCopy(value: unknown, depth = 0, budget = { nodes: 0 }): unknown {
  if (++budget.nodes > 200_000 || depth > 128) throw new Error("budget-exceeded");
  if (value === null || typeof value === "string" || typeof value === "boolean" || value === undefined) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || utilTypes.isProxy(value)) throw new Error("missing-source");
  const array = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== null && proto !== (array ? Array.prototype : Object.prototype)) throw new Error("missing-source");
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === "length") continue;
    if (typeof key !== "string") throw new Error("missing-source");
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) throw new Error("missing-source");
    result[key] = k1DataCopy(ownField(value, key), depth + 1, budget);
  }
  if (!array) return result;
  const length = ownField(value, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > 200_000
    || Object.keys(result).length !== length) throw new Error("missing-source");
  return Array.from({ length }, (_, i) => {
    if (!Object.hasOwn(result, String(i))) throw new Error("missing-source");
    return result[String(i)];
  });
}

export function buildK1EditPreview(identity: K1SemanticIdentity, path: string, current: string | undefined,
  args: JsonObject): K1DisplayEnvelope {
  let edits: FileEditRequest[] | undefined;
  let data: JsonObject;
  try {
    data = k1DataCopy(args) as JsonObject;
    // Compare data-only copies, not accessors or caller-controlled serialization.
    if (utilTypes.isProxy(identity)) throw new Error("missing-source");
    const descriptor = Object.getOwnPropertyDescriptor(identity, "raw");
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) throw new Error("missing-source");
    const raw = k1DataCopy(ownField(identity, "raw"));
    const rawArgs = ownField(raw, "args");
    if (!isDeepStrictEqual(data, k1DataCopy(rawArgs))) throw new Error("missing-source");
    edits = editRequestsFromArguments(data);
  } catch {
    const pathField = k1Field("f0", path, ["path"]);
    return k1ReviewDisplay(identity, [pathField], pathField,
      { status: "unavailable", reason: "source-map", sources: [] }, ["missing-source"]);
  }
  if (edits === undefined) {
    const pathField = k1Field("f0", path, ["path"]);
    return k1ReviewDisplay(identity, [pathField], pathField,
      { status: "unavailable", reason: "invalid-input", sources: [] });
  }
  const batch = Array.isArray(data["edits"]) && data["edits"].length > 0;
  const leafPath = (index: number, key: string): readonly (string | number)[] => batch ? ["args", "edits", index, key] : ["args", key];
  if (current === undefined) {
    const pathField = k1Field("f0", path, ["path"]);
    const fields = [pathField];
    const rows: CoreReviewRow[] = [];
    const required: CoreReviewSpan[] = [];
    for (const [index, edit] of edits.entries()) {
      for (const [key, original, kind] of [["oldString", edit.oldString, "del"], ["newString", edit.newString, "add"]] as const) {
        const fieldId = `f${fields.length}`;
        fields.push({ ...k1Field(fieldId, original, leafPath(index, key)), role: "json-value", originalKey: key });
        const span = { fieldId, start: 0, end: original.length };
        rows.push({ rowId: `e${rows.length}`, kind, required: true,
          parts: [{ kind: "literal", text: kind === "del" ? "-" : "+" }, { kind: "source", span, quote: "none" }] });
        required.push(span);
      }
    }
    return k1ReviewDisplay(identity, fields, pathField,
      { status: "complete", document: { sources: [], rows, required } }, ["missing-source"]);
  }
  const reviewed = applyFileEditsForReview(current, edits);
  const sources = reviewed.display.status === "unavailable" ? reviewed.display.sources : reviewed.display.document.sources;
  const pathId = `f${Math.max(...sources.map((s) => Number(s.fieldId.slice(1)))) + 1}`;
  const pathField = k1Field(pathId, path, ["path"]);
  const problems: K1Problem[] = [];
  const fields: K1FieldInput[] = sources.map((source): K1FieldInput => {
    if (source.role === "path") return { fieldId: source.fieldId, original: source.original, role: "text",
      source: { kind: "derived", operation: "core-path-placeholder", parents: [{ fieldId: pathId, sourceStart: 0, sourceEnd: 0 }] } };
    if (source.role === "before") return k1Field(source.fieldId, source.original, ["current"]);
    if (source.role === "edit-old" || source.role === "edit-new") {
      const number = Number(source.fieldId.slice(1));
      const index = Math.floor((number - 3) / 2), key = source.role === "edit-old" ? "oldString" : "newString";
      return { ...k1Field(source.fieldId, source.original, leafPath(index, key)), role: "json-value", originalKey: key };
    }
    // Core's contributor map is conservative, not a string-concatenation map.
    // Reuse exact splice offsets where the output is the exact original input;
    // normalization/reindent transforms remain explicitly unsupported here.
    const parents: K1SourceSpan[] = [];
    let cursor = 0;
    for (const replacement of reviewed.replacements) {
      if (replacement.before.start < cursor || source.original.slice(replacement.after.start, replacement.after.end)
        !== edits[replacement.editIndex]!.newString) problems.push("unsupported-transform");
      parents.push({ fieldId: "f1", sourceStart: cursor, sourceEnd: replacement.before.start },
        { fieldId: replacement.input.fieldId, sourceStart: replacement.input.start, sourceEnd: replacement.input.end });
      cursor = replacement.before.end;
    }
    parents.push({ fieldId: "f1", sourceStart: cursor, sourceEnd: current.length });
    return { fieldId: source.fieldId, original: source.original, role: "text",
      source: { kind: "derived", operation: "core-exact-splice", parents } };
  });
  fields.push(pathField);
  return k1ReviewDisplay(identity, fields, pathField, reviewed.display, problems);
}
