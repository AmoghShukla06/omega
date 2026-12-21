/**
 * Cutting text short for display or a saved preview without leaving a credential's start behind.
 * A cut can end inside a registered value (a credential-named
 * environment value, or a key saved in the connect store), and with nothing after the start no later boundary can tell it
 * from ordinary text. Every display cut of text that can carry free text goes through {@link cutForDisplay}; a field
 * that should have a known shape (a date, a hex hash, a digest) goes through {@link cutShaped}. Covers REGISTERED values
 * only: a value the process does not hold is not known here (a declared coverage limit).
 */
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { maskCutText, maskWholeThenCut, withoutRegisteredStartOf } from "./environment-variable-name.js";

/** Masks a text whole before a producer normalizes it (environment-variable-name.ts maskForDisplay). */
export { maskForDisplay } from "./environment-variable-name.js";

/**
 * Characters of a registered value's start that a cut text may not end with:
 * {@link cutForDisplay} drops a trailing fragment of this many characters or more that is a
 * start of a registered value (any output spelling), for text whose value tail was already lost before it was cut (a
 * read cap). A cut cutForDisplay makes itself leaves no start at all: the text is masked whole before it is cut. The
 * token error body screen's VALUE_PREFIX_MIN (connect/token-error-body.ts) is this constant.
 */
export const DISPLAY_CUT_PREFIX_MIN = 3;

/**
 * `text` cut to `max` characters, masked WHOLE for registered values BEFORE the cut (environment-variable-name.ts
 * maskWholeThenCut), never between a surrogate pair's halves, the cut text masked again as a
 * stream's end, and a trailing start of a registered value of {@link DISPLAY_CUT_PREFIX_MIN} or more characters dropped;
 * `suffix` when it was cut. Reads what the output boundary reads, in the same scope: the credential-named environment
 * values always, the saved keys only when the text holds a candidate run. Text not longer than `max` is returned
 * unchanged, so short ordinary output stays zero-touch; its sink's own protection applies to it as before.
 */
export function cutForDisplay(text: string, max: number, suffix = "", remembered: readonly string[] = []): string { // remembered: values this invocation holds that are not registered (a deploy token, project secrets), masked as registered ones are
  return text.length <= max ? text : `${maskWholeThenCut(text, max, DISPLAY_CUT_PREFIX_MIN, remembered)}${suffix}`;
}

/**
 * `text`, whose end may be a cut made before it got here (a read cap), without a trailing start of a registered value of
 * {@link DISPLAY_CUT_PREFIX_MIN} or more characters (any output spelling; environment-variable-name.ts
 * withoutRegisteredStartOf), in {@link cutForDisplay}'s read scope. Masks nothing else: mask the text whole first
 * ({@link maskForDisplay}).
 */
export function withoutRegisteredStart(text: string): string {
  return withoutRegisteredStartOf(text, DISPLAY_CUT_PREFIX_MIN);
}

/**
 * A field that should have `shape` (a date or a hash): its first `max` characters, masked FIRST (registered values, as
 * {@link cutForDisplay} reads them), then checked against `shape` (a shape is not
 * provenance, so a registered value that looks like a date or a hash is masked). What fails the check is not shown: only
 * the placeholder and "…" (fail closed; a server or file can put any text in such a field).
 */
export function cutShaped(value: string, max: number, shape: RegExp): string {
  const shown = maskCutText(value.slice(0, max));
  return regExpTest(shape, shown) ? shown : `${REDACTED_PLACEHOLDER}…`;
}

/** A calendar date, optionally with the time to the minute ("2026-11-02", "2026-11-02T08:21"). */
export const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2})?$/u;
/** Hexadecimal digits (a commit, a fingerprint). */
export const HEX_SHAPE = /^[0-9a-f]+$/iu;
/** A "sha256:" digest, cut anywhere in its hex. */
export const DIGEST_SHAPE = /^sha256:[0-9a-f]*$/u;

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpTest } from "./own-fields.js";

/** Characters a terminal shows as nothing or deletes: C0 controls but tab, newline and ESC (escape sequences are the sanitizers' and token-error-body.ts's own: an SGR cut by the read cap is withheld there), DEL, C1, soft hyphen, zero-width and direction marks, BOM. */
const INVISIBLE_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2060\ufeff]/gu;

/**
 * `text` without the characters a terminal shows as nothing ({@link INVISIBLE_CHARACTERS}). A registered value with them
 * between its characters is not an exact registered spelling, so a producer that masks and cuts `text` must delete them
 * FIRST: the terminal's own sanitizer deletes them later, and what the mask missed and the cut left then reads as the
 * value or its start (adversarial r2: S1, S3, S5; S2's terminalText does the same).
 */
export function withoutInvisibleCharacters(text: string): string {
  return text.replace(INVISIBLE_CHARACTERS, "");
}

/**
 * THE display helper for text that can carry a registered value (r5, fi-security ADDENDUM-4 R1/R2): NORMALISE
 * (C0 but the tab and newline the output keeps, a CR as a newline there, DEL, C1, zero-width, soft hyphen, bidi marks and
 * the other invisible characters deleted), THEN mask registered and `remembered` values WHOLE in every output spelling
 * (also when split only by a kept tab or newline), THEN cut to `max`, THEN drop a trailing start of a registered value of
 * {@link DISPLAY_CUT_PREFIX_MIN} or more characters; `suffix` when it was cut (environment-variable-name.ts
 * normaliseMaskCut). Unlike {@link cutForDisplay}, the text is normalised and masked even when it is not longer than
 * `max` (no later step may delete a character and rejoin a value). `max` undefined: normalise and mask only.
 * `endWasCut`: the text was cut before it got here (a read cap), so a trailing start is dropped even without a cut here.
 * `keepPartialEscape`: a trailing unfinished CSI or ESC is kept for the caller's own cut-tail drop (a capped read); deleted otherwise.
 */
export function displayText(text: string, options: { readonly max?: number; readonly suffix?: string; readonly remembered?: readonly string[]; readonly keepTab?: boolean; readonly keepNewline?: boolean; readonly endWasCut?: boolean; readonly keepPartialEscape?: boolean } = {}): string {
  return normaliseMaskCut(text, { ...options, prefixMin: DISPLAY_CUT_PREFIX_MIN });
}

/** {@link displayText}'s first step alone (environment-variable-name.ts normalisedForDisplay). */
export { normalisedForDisplay } from "./environment-variable-name.js";

// Imported last so the line numbers above are unchanged.
import { normaliseMaskCut } from "./environment-variable-name.js";

/**
 * {@link displayText} for one command invocation that shows many texts: the environment's credential values are read
 * once, when the masker is made, and every text is normalised, masked whole and cut as {@link displayText} does it, so
 * the output is the same text for text. Make one per invocation: a value the environment gains later is not in it.
 */
export function displayTextMasker(): (text: string, options?: Parameters<typeof displayText>[1]) => string {
  const environment = prepareDisplayEnvironmentSecrets();
  return (text, options = {}) => normaliseMaskCut(text, { ...options, prefixMin: DISPLAY_CUT_PREFIX_MIN, environment });
}

import { prepareDisplayEnvironmentSecrets } from "./environment-variable-name.js";
