import { buildK1Display, isK1DisplayFor, k1OriginalRedactions, renderK1Section,
  type K1DisplayEnvelope, type K1SemanticIdentity } from "./decision-surface-envelope.js";
import { redactApprovalTextWithCount } from "./sensitive-text-redaction.js";
import { APPROVAL_HIDDEN_TEXT_WARNING, countAddedRedactionSpans, formatApprovalMaskedNotice, hasHiddenApprovalText, sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

export interface ChatLineDiff {
  readonly removed: readonly string[];
  readonly added: readonly string[];
}

/** Minimal line diff: changed middle region after trimming common prefix and suffix. */
export function computeLineDiff(oldText: string, newText: string): ChatLineDiff {
  const before = oldText.length > 0 ? oldText.split("\n") : [];
  const after = newText.split("\n");
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    removed: before.slice(prefix, before.length - suffix),
    added: after.slice(prefix, after.length - suffix)
  };
}

const EDIT_DIFF_PREVIEW_LINES = 20;

/** The direct line-mode yes path may authorize only the changed rows this card printed. */
export function editDiffFullyShown(diff: ChatLineDiff): boolean {
  return diff.removed.length <= EDIT_DIFF_PREVIEW_LINES && diff.added.length <= EDIT_DIFF_PREVIEW_LINES;
}

export function renderEditDiffCard(
  pathArg: string,
  diff: ChatLineDiff,
  isNew: boolean,
  color: boolean,
  hasHiddenControlCharacters = false,
  origin?: string
): string {
  return renderDiffCard({
    pathArg,
    diff,
    isNew,
    color,
    hasHiddenControlCharacters,
    ...(origin === undefined ? {} : { origin }),
    footer: "apply this edit? [y]es \u00b7 [N]o"
  });
}

export function renderReadOnlyEditDiffCard(
  pathArg: string,
  diff: ChatLineDiff,
  isNew: boolean,
  color: boolean
): string {
  return renderDiffCard({
    pathArg,
    diff,
    isNew,
    color,
    footer: "recent applied edit"
  });
}

function renderDiffCard(input: {
  readonly pathArg: string;
  readonly diff: ChatLineDiff;
  readonly isNew: boolean;
  readonly color: boolean;
  readonly footer: string;
  readonly hasHiddenControlCharacters?: boolean;
  readonly origin?: string;
}): string {
  const max = EDIT_DIFF_PREVIEW_LINES;
  const head = input.color ? "\x1b[90m" : "";
  const red = input.color ? "\x1b[31m" : "";
  const green = input.color ? "\x1b[32m" : "";
  const reset = input.color ? "\x1b[0m" : "";
  const lines: string[] = [];
  let maskedSpans = 0;
  const display = (raw: string): string => {
    const res = redactApprovalTextWithCount(sanitizeExternalTerminalText(raw));
    maskedSpans += res.maskedSpans;
    return res.text;
  };
  lines.push(`${head}  \u250c edit \u00b7 ${display(input.pathArg)}${input.isNew ? " (new file)" : ""} \u00b7 -${input.diff.removed.length} +${input.diff.added.length}${reset}`);
  if (input.origin !== undefined) {
    for (const line of display(input.origin).split("\n")) {
      lines.push(`${head}  │ from · ${line}${reset}`);
    }
  }
  for (const removed of input.diff.removed.slice(0, max)) {
    lines.push(`${red}  \u2502 - ${display(removed)}${reset}`);
  }
  if (input.diff.removed.length > max) {
    lines.push(`${head}  \u2502   ... ${input.diff.removed.length - max} more removed${reset}`);
  }
  for (const added of input.diff.added.slice(0, max)) {
    lines.push(`${green}  \u2502 + ${display(added)}${reset}`);
  }
  if (input.diff.added.length > max) {
    lines.push(`${head}  \u2502   ... ${input.diff.added.length - max} more added${reset}`);
  }
  if (input.hasHiddenControlCharacters === true || hasHiddenApprovalText([input.pathArg, input.diff.removed, input.diff.added, input.origin])) {
    lines.push(`${head}  \u2502 ${APPROVAL_HIDDEN_TEXT_WARNING}${reset}`);
  }
  if (maskedSpans > 0) {
    lines.push(`${head}  \u2502 ${formatApprovalMaskedNotice(maskedSpans)}${reset}`);
  }
  lines.push(`${head}  \u2514 ${sanitizeExternalTerminalText(input.footer)}${reset}`);
  return `\n${lines.join("\n")}\n`;
}

/**
 * Fields holding file text: the bound `current`/`proposed` originals and any
 * derived field with a parent that reaches one of them (an exact splice of the
 * current file). Request leaves, the path and placeholders never qualify.
 */
function k1FileContentFieldIds(display: K1DisplayEnvelope): ReadonlySet<string> {
  const byId = new Map(display.fields.map((field) => [field.fieldId, field]));
  const memo = new Map<string, boolean>();
  const fromFile = (fieldId: string): boolean => {
    const known = memo.get(fieldId);
    if (known !== undefined) return known;
    memo.set(fieldId, false);
    const source = byId.get(fieldId)?.source;
    const result = source?.kind === "original"
      ? source.path.length === 1 && (source.path[0] === "current" || source.path[0] === "proposed")
      : source?.kind === "derived" ? source.parents.some((parent) => fromFile(parent.fieldId)) : false;
    memo.set(fieldId, result);
    return result;
  };
  return new Set(display.fields.map((field) => field.fieldId).filter(fromFile));
}

/** Display only: this never manufactures a physical-paint receipt or a grant. */
export function renderK1EditDiffCard(identity: K1SemanticIdentity, display: K1DisplayEnvelope,
  isNew: boolean, color: boolean): { readonly text: string; readonly display: K1DisplayEnvelope } {
  if (!isK1DisplayFor(identity, display)) {
    return { text: "", display: buildK1Display(identity, { fields: [], sections: [], required: [], byteDomains: [],
      inheritedHidden: true, problems: ["invalid-identity"] }, k1OriginalRedactions) };
  }
  const path = renderK1Section(display, "command", "preview");
  const detail = renderK1Section(display, "detail", "preview");
  if (!path.complete || !detail.complete) return { text: "", display };
  // Headline counts are file mutations only: del/add rows that show the bound
  // current/proposed file text. Request-leaf review rows (oldString/newString)
  // stay in the body and in the requirements but are not changed file lines.
  const fileFields = k1FileContentFieldIds(display);
  const rows = (display.sections.find((section) => section.slot === "detail")?.lines ?? [])
    .filter((line) => line.parts.some((part) => part.kind === "field" && fileFields.has(part.fieldId)));
  const removed = rows.filter((line) => line.tone === "del").length;
  const added = rows.filter((line) => line.tone === "add").length;
  const head = color ? "\x1b[90m" : "";
  const reset = color ? "\x1b[0m" : "";
  const safePath = path.text.split("\n").join("\n  │ ");
  const lines = [`${head}  ┌ edit · ${safePath}${isNew ? " (new file)" : ""} · -${removed} +${added}${reset}`];
  // This is a capped VIEW of the rendered recipe, never a source producer.
  // The returned envelope still has every row/span/requirement. The direct IO
  // owner must attest real fitting paint; printing this string is not review.
  const body = detail.text.split("\n");
  const limit = EDIT_DIFF_PREVIEW_LINES * 2;
  for (const line of body.slice(0, limit)) lines.push(`${head}  │ ${line}${reset}`);
  if (body.length > limit) lines.push(`${head}  │ … +${body.length - limit} more diff lines${reset}`);
  const renderedFieldIds = new Set([...path.spans, ...detail.spans].map((span) => span.fieldId));
  const k1MaskedSpans = display.fields.reduce((total, field) => {
    if (field.redactions.length === 0 || (renderedFieldIds.size > 0 && !renderedFieldIds.has(field.fieldId))) return total;
    return total + field.redactions.reduce((sum, redaction) => sum + Math.max(1, countAddedRedactionSpans(field.original, redaction.replacement)), 0);
  }, 0);
  if (display.hasHidden) lines.push(`${head}  │ ${APPROVAL_HIDDEN_TEXT_WARNING}${reset}`);
  if (k1MaskedSpans > 0) lines.push(`${head}  │ ${formatApprovalMaskedNotice(k1MaskedSpans)}${reset}`);
  lines.push(`${head}  └ apply this edit? [y]es · [N]o${reset}`);
  return { text: `\n${lines.join("\n")}\n`, display };
}
