import { regExpMatchAll, regExpReplace, regExpTest } from "../own-fields.js";
import { redactApprovalVisibleText } from "./sensitive-text-redaction.js";
import {
  characterCode,
  sanitizeExternalTerminalText,
  sanitizeTerminalTextShowingDirection,
} from "./terminal-text-sanitizer.js";

/**
 * Text on an approval or trust card shows every character a person approves. The ones a terminal draws as nothing or
 * as blank, and the ones that change direction, are written out as codes (`\u200b`, `\u{e0041}`).
 */

/** Scripts that spell words with the two zero-width joiners. */
const JOINING = [
  "Arabic",
  "Syriac",
  "Mongolian",
  "Devanagari",
  "Bengali",
  "Gurmukhi",
  "Gujarati",
  "Oriya",
  "Tamil",
  "Telugu",
  "Kannada",
  "Malayalam",
  "Sinhala",
  "Khmer",
  "Myanmar",
]
  .map((script) => `\\p{Script=${script}}`)
  .join("");
/** Chinese and Japanese text, with its punctuation: what a U+3000 space is written between. */
const IDEOGRAPHIC =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3001-\\u301f\\uff01-\\uff60]";
/** One such character where a script or an emoji needs it: it stays, so ordinary text reads as it was written. */
const IN_ITS_PLACE = [
  `(?<=[${JOINING}\\p{M}])[\\u200c\\u200d](?=[${JOINING}\\p{M}])`,
  "(?<=[\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\ufe0f])\\u200d(?=\\p{Extended_Pictographic})",
  "(?<=\\p{Extended_Pictographic})[\\ufe0e\\ufe0f]",
  "(?<=[#*0-9])\\ufe0f(?=\\u20e3)",
  "(?<=\\p{Script=Han})[\\u{e0100}-\\u{e01ef}]",
  `(?<=${IDEOGRAPHIC}|^[-+ ]?)\\u3000(?=${IDEOGRAPHIC})`,
].join("|");
/** Format and direction characters, every space but the ASCII one, and characters that are drawn blank. */
const UNSEEN =
  "[\\p{Cf}\\p{Default_Ignorable_Code_Point}\\p{Zl}\\p{Zp}\\p{Cs}\\u2800\\u{13441}\\u{13442}\\u{16fe4}\\u{1d159}]|(?! )\\p{Zs}";
const UNSEEN_TEXT = new RegExp(`(?!${IN_ITS_PLACE})(?:${UNSEEN})`, "mu");
const DRAWN_OTHERWISE = new RegExp(`\\t|${UNSEEN_TEXT.source}`, "gmu");

/** A tab is two spaces, as in the edit previews. */
const drawnAs = (character: string): string =>
  character === "\t" ? "  " : characterCode(character);

/** Whether `text` has characters a card writes out as codes: the card then says that it found hidden characters. */
export function hasUnseenText(text: string): boolean {
  return regExpTest(UNSEEN_TEXT, text);
}

/** `text` as a card draws it. Measured and painted text must be the same, so nothing else draws a tab or a code. */
export function drawnApprovalText(text: string): string {
  return regExpReplace(text, DRAWN_OTHERWISE, (character) => drawnAs(character));
}

/** How much of `text` the first `length` characters of its {@link drawnApprovalText} stand for. */
export function approvalTextLength(text: string, length: number): number {
  let added = 0;
  let end = length;
  for (const { 0: character, index } of regExpMatchAll(text, DRAWN_OTHERWISE)) {
    if (index + added >= length) break;
    added += drawnAs(character).length - character.length;
    end = Math.max(index + character.length, length - added);
  }
  return Math.min(end, text.length);
}

/**
 * {@link sanitizeExternalTerminalText} for text a person approves: direction controls and line separators are written
 * out as codes, not dropped. Text that holds a secret loses them, because a code inside the secret would keep part of
 * it from being masked; the card still says that it found hidden characters.
 */
export function sanitizeApprovalText(text: string): string {
  const plain = sanitizeExternalTerminalText(text);
  const shown = sanitizeTerminalTextShowingDirection(text);
  return shown === plain || redactApprovalVisibleText(plain) !== plain ? plain : shown;
}
