/**
 * Terminal-text sanitization for EXTERNAL (model/tool-originated) output.
 *
 * Line mode used to pass raw assistant/tool text straight to the terminal, so a model or tool that
 * emitted `ESC ] 0 ; evil BEL` could retitle the window, clear the screen, or smuggle arbitrary
 * control sequences into the operator's terminal (QA 2026-07-02 #13). This module is the single
 * choke point that strips those sequences from text Omega did NOT author, while leaving Omega's own
 * styled output (theme SGR colors, tool-card borders) untouched — sanitize the model/tool text
 * FIRST, then apply Omega styling on top.
 *
 * The character-level rule is extracted from the TUI notifier (`chat/tui/notify.ts`), which already
 * refused to forward control chars into its OSC payloads; line mode now shares the same core.
 */

import { ownField, regExpMatch, regExpReplace } from "../own-fields.js";
export { redactApprovalTextWithCount } from "./sensitive-text-redaction.js";

/** CSI and short ESC sequences; string sequences are handled by the linear scan below. */
const TERMINAL_SEQUENCE_PATTERN = new RegExp(
  [
    "(?:\\u001b\\[|\\u009b)[0-?]*[ -/]*[@-~]",
    "\\u001b[ -/]*[0-~]"
  ].join("|"),
  "g"
);

/**
 * Terminator lookup and left-to-right scan ported from sanitizedTerminalText in
 * environment-variable-name.ts (reference blob d546510d8655c07fb1c2aaf5e0e816d71b9c267b).
 * Index each position's next BEL, ESC \ or C1 ST once: repeated unterminated OSC/DCS/SOS/PM/APC
 * introducers must not each rescan the remaining suffix. Keep the base regex's acceptance of all
 * three terminators for every string kind, including C1 introducers and nested payloads.
 */
function stripTerminalSequences(text: string): string {
  const n = text.length;
  const terminatorEnd = new Int32Array(n + 1).fill(-1);
  for (let i = n - 1; i >= 0; i -= 1) {
    const c = text.charCodeAt(i);
    terminatorEnd[i] = c === 0x07 || c === 0x9c
      ? i + 1
      : c === 0x1b && text.charCodeAt(i + 1) === 0x5c ? i + 2 : terminatorEnd[i + 1]!;
  }

  let out = "";
  let kept = 0;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    const d = text.charCodeAt(i + 1);
    const introducer = c === 0x1b && (d === 0x5d || d === 0x50 || d === 0x58 || d === 0x5e || d === 0x5f)
      ? 2 : c === 0x90 || c === 0x98 || (c >= 0x9d && c <= 0x9f) ? 1 : 0;
    const end = introducer > 0 ? terminatorEnd[i + introducer]! : -1;
    if (end === -1) {
      i += 1;
      continue;
    }
    // Neither remaining regex branch can consume a string introducer. Run them on each kept
    // original span, NOT on the joined result: joining first could manufacture a new escape
    // sequence across a removed payload, unlike the base's single leftmost-first replacement.
    out += text.slice(kept, i).replace(TERMINAL_SEQUENCE_PATTERN, "");
    i = end;
    kept = end;
  }
  // Unterminated strings still fall back to the unchanged short-ESC/control-character rules.
  return out + text.slice(kept).replace(TERMINAL_SEQUENCE_PATTERN, "");
}

/** C0 (except LF/TAB), DEL, C1, Unicode separators, and bidi controls that survive sequence removal. */
const TERMINAL_UNSAFE_TEXT_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

/** Quick guard so clean text (the overwhelmingly common case) costs one regex test and no rewrite. */
const NEEDS_SANITIZING_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;

/** OSC payloads are single-line and must not contain any control, bidi, or Unicode line separator. */
const OSC_PAYLOAD_UNSAFE_PATTERN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

/** Characters JSON.stringify leaves literal but which can affect a terminal or reorder displayed JSON. */
const JSON_TERMINAL_UNSAFE_PATTERN = /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

/**
 * Strip terminal escape sequences and control characters from model/tool-originated text before it
 * is written to the terminal. Newlines and tabs are preserved (multi-line replies stay multi-line);
 * `\r\n` is normalized to `\n` and lone `\r` is dropped (a raw CR can overwrite the current line).
 */
export function sanitizeExternalTerminalText(text: string): string {
  if (text.length === 0 || !NEEDS_SANITIZING_PATTERN.test(text)) {
    return text;
  }
  return withoutTerminalSequences(text, "");
}

/**
 * Replace EVERY control character (including \n and \t) with a space — the stricter single-line rule
 * the TUI notifier uses for OSC payloads, extracted here so both surfaces share one implementation.
 */
export function replaceControlCharsWithSpaces(text: string): string {
  return text.replace(OSC_PAYLOAD_UNSAFE_PATTERN, " ");
}

/**
 * Serialize JSON for terminal output without changing its data model. JSON.stringify already escapes
 * C0 controls; this additionally escapes DEL/C1, bidi controls, and Unicode line separators that it
 * normally emits literally. JSON.parse of the result reconstructs the exact original values.
 */
export function stringifyTerminalSafeJson(value: unknown, space?: string | number): string {
  const serialized = JSON.stringify(value, null, space);
  if (serialized === undefined) {
    throw new TypeError("Value is not JSON-serializable.");
  }
  return serialized.replace(JSON_TERMINAL_UNSAFE_PATTERN, (char) =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

/** Approval display provenance: inspect before escaping, redaction, folding or clipping. */
export function hasHiddenApprovalText(value: unknown, decodeUriComponent = false): boolean {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string") {
      if (sanitizeExternalTerminalText(item) !== item || /\p{Cf}/u.test(item)) return true;
      // Managed handoffs already carry URL-encoded origin/path text. Inspect one decoded layer
      // for disclosure only; neither the destination nor the request is rewritten.
      if (decodeUriComponent) {
        try {
          const decoded = decodeURIComponent(item);
          if (decoded !== item && hasHiddenApprovalText(decoded)) return true;
        } catch { /* malformed percent escapes remain visible as written */ }
      }
    } else if (item !== null && typeof item === "object" && !seen.has(item)) {
      seen.add(item);
      for (const key of Object.keys(item)) {
        pending.push(key, ownField(item, key));
      }
    }
  }
  return false;
}

const REDACTED_MARKER_SPAN_RE = /\[redacted(?:-[a-z0-9-]+)?\]/giu;

/** Count `[redacted*]` spans newly introduced between `before` and `after`. */
export function countAddedRedactionSpans(before: string, after: string): number {
  if (after === before) return 0;
  const beforeCount = regExpMatch(before, REDACTED_MARKER_SPAN_RE)?.length ?? 0;
  const afterCount = regExpMatch(after, REDACTED_MARKER_SPAN_RE)?.length ?? 0;
  return Math.max(0, afterCount - beforeCount);
}

/** Explicit disclosure printed on any approval card whose displayed text masked one or more sensitive spans. */
export function formatApprovalMaskedNotice(maskedSpanCount: number): string {
  const count = Math.max(1, Math.floor(maskedSpanCount));
  return `Display masked: ${count} ${count === 1 ? "span" : "spans"} redacted in view; you approve the original.`;
}

export const APPROVAL_HIDDEN_TEXT_WARNING = "Hidden characters found. View hides unsafe types; you approve the original.";

function withoutTerminalSequences(text: string, unsafe: string | ((character: string) => string)): string {
  return regExpReplace(stripTerminalSequences(regExpReplace(text, /\r\n/g, "\n")), TERMINAL_UNSAFE_TEXT_PATTERN, unsafe);
}

/** {@link sanitizeExternalTerminalText}, but direction controls and line separators are written out as codes. */
export function sanitizeTerminalTextShowingDirection(text: string): string {
  return NEEDS_SANITIZING_PATTERN.test(text)
    ? withoutTerminalSequences(text, (character) => character > "\u009f" ? characterCode(character) : "") : text;
}

/** `\u200b` or `\u{e0041}`: how a card writes a character that cannot be seen. */
export function characterCode(character: string): string {
  const code = character.codePointAt(0)!;
  const digits = code >= 0xd800 && code <= 0xdfff ? code.toString(16).toUpperCase() : code.toString(16);
  return code <= 0xffff ? `\\u${digits.padStart(4, "0")}` : `\\u{${code.toString(16)}}`;
}

/** The shared sanitizer strips terminal controls; visible escapes also close format and row-spoofing gaps. */
export function workflowApprovalTerminalText(value: string): string {
  return regExpReplace(sanitizeExternalTerminalText(value), /[\p{Cf}\n\t\uD800-\uDFFF]/gu, characterCode);
}

/** `invisible` with a letter or mark of `script` on each side. */
const between = (script: string, invisible: string): string => {
  const letter = `(?=[\\p{L}\\p{M}])\\p{scx=${script}}`;
  return `(?<=${letter})${invisible}(?=${letter})`;
};

/**
 * Characters that are drawn as nothing but are spelling: without them the text around them is drawn differently. Each one
 * counts only next to the characters it belongs to, so a second one in a row, or one in Latin text, does not.
 */
const SPELLING = [
  // An emoji's own form, a key cap, and emoji joined into one.
  "(?<=\\p{Extended_Pictographic})[\\ufe0e\\ufe0f]",
  "(?<=[0-9#*])\\ufe0f(?=\\u20e3)",
  "(?<=\\p{Extended_Pictographic}\\ufe0f?|\\p{Emoji_Modifier})\\u200d(?=\\p{Extended_Pictographic})",
  // Joiners in scripts whose letters join, also after the sign that ends a syllable at the end of a word.
  ...["Arab", "Syrc", "Deva", "Beng", "Guru", "Gujr", "Orya", "Taml", "Telu", "Knda", "Mlym", "Sinh"].map(
    (script) => between(script, "[\\u200c\\u200d]"),
  ),
  "(?<=[\\u094d\\u09cd\\u0a4d\\u0acd\\u0b4d\\u0bcd\\u0c4d\\u0ccd\\u0d4d\\u0dca])[\\u200c\\u200d](?![A-Za-z0-9])",
  // The break between words in scripts written without spaces.
  ...["Khmr", "Thai", "Laoo", "Mymr"].map((script) => between(script, "\\u200b")),
  // The form of a Chinese or Japanese character, or of a Mongolian letter.
  "(?<=\\p{Script=Han})[\\ufe00-\\ufe02\\u{e0100}-\\u{e01ef}]",
  "(?<=\\p{Script=Mong})[\\u180b-\\u180e]",
].join("|");

const UNSEEN_CHARACTER = new RegExp(
  `(?!${SPELLING})[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\u2800]`,
  "gu",
);

/**
 * Outside text as one printable line with nothing dropped: a control character (escape sequences and line breaks included),
 * a bidi control, a lone surrogate and any character a terminal draws as nothing is written as `\uXXXX`, except where it is
 * part of how a word or an emoji is written ({@link SPELLING}). It cannot move the
 * cursor, clear a line, reorder or hide text. Unlike {@link sanitizeExternalTerminalText} it removes nothing, so a command
 * shown through it is the whole command. Screens use it through `printableName` and `laidOutLine` (consent-text.ts).
 */
export function printableLine(name: string): string {
  return regExpReplace(name, UNSEEN_CHARACTER, (character) => {
    const code = character.codePointAt(0)!.toString(16);
    return code.length <= 4 ? `\\u${code.padStart(4, "0")}` : `\\u{${code}}`;
  });
}
