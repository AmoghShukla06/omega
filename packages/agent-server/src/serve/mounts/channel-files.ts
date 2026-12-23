import { BINARY_TYPES, channelFilename, contentParts, foldedAndMasked, maskedAgain, ownDataField } from "@omega/core/run-output-files";
import { linkSafeName } from "@omega/gateway";

export { ownDataField as ownField, detectMimeType, channelFilename, splitReplyOutput, CHANNEL_FILES_MAX_COUNT, CHANNEL_FILE_MAX_BYTES, CHANNEL_FILES_MAX_TOTAL_BYTES } from "@omega/core/run-output-files";
export type { ChannelReplyParts } from "@omega/core/run-output-files";

/** The most file names a failed run's notice lists; the rest are counted. */
export const WITHHELD_NAMES_MAX = 5;
/** The longest a listed file name is, in characters, the added zero-width spaces and the closing ellipsis included. */
export const WITHHELD_NAME_MAX_LENGTH = 60;
const GRAPHEMES = new Intl.Segmenter("en", { granularity: "grapheme" });
const PLAIN_MARKUP = "*_~`|[]()<>\\#@:&\"'";
const plainText = (text: string) => Array.from(text, char => PLAIN_MARKUP.includes(char) ? "-" : char).join("").replace(/\s+/g, " ").trim();
/**
 * A file name to show in a failed run's notice: plain text on one line, through the same steps as {@link channelFilename}.
 * Invisible and bidirectional characters are dropped, NFKC folds lookalike characters to their ASCII forms and known credential
 * values are masked; then every character a chat app reads as markup, a link, a mention or a channel reference becomes `-`, the
 * masker runs again, and the gateway's `linkSafeName` (the one the Not attached notice uses) puts a zero-width space before every
 * dot-like and slash-like character and breaks scheme prefixes, so the name does not auto-link. A name longer than 60 characters,
 * those spaces counted, is cut at a whole visible character and ends with `…`. Empty when the masker refuses.
 */
export function plainFilename(name: string, maskValues: (text: string) => string): string {
  const masked = foldedAndMasked(name, maskValues);
  if (masked === undefined) return "";
  const plain = maskedAgain(plainText(masked), maskValues, plainText);
  if (plain === undefined) return "";
  const defanged = linkSafeName(plain);
  if (Array.from(defanged).length <= WITHHELD_NAME_MAX_LENGTH) return defanged;
  // Whole visible characters (grapheme clusters, so a flag or a keycap stays whole) while the code points fit beside the ellipsis.
  let kept = "", length = 0;
  for (const { segment } of GRAPHEMES.segment(defanged)) {
    const size = Array.from(segment).length;
    if (length + size > WITHHELD_NAME_MAX_LENGTH - 1) break;
    kept += segment; length += size;
  }
  return `${kept.replace(/(?<!\u200b)\u200b+$/u, "")}…`;
}

/**
 * What a run held back when it ended without finishing: whether it had any text, and the files with data (counted, and named by
 * file name only; a file with no usable name is counted and not named). Nothing is decoded and nothing is read but own data fields. A native failed run's output is `{ error }`, which
 * is not content parts, so it holds nothing back.
 */
export function withheldSummary(output: unknown, maskValues: (text: string) => string = text => text): { readonly text: boolean; readonly files: number; readonly names: readonly string[] } {
  const parts = contentParts(output) ?? contentParts(ownDataField(output, "content"));
  if (parts === undefined) return { text: false, files: 0, names: [] };
  let text = false, files = 0; const names: string[] = [];
  for (const part of parts) {
    const type = ownDataField(part, "type") as string;
    if (type === "text") { const value = ownDataField(part, "text"); if (typeof value === "string" && value !== "") text = true; continue; }
    if (!BINARY_TYPES.has(type)) continue;
    const data = ownDataField(part, "data"), rawName = ownDataField(part, "filename");
    if (typeof data !== "string" || data === "") continue;
    files += 1;
    // A file with no usable name (none given, or one the masker refuses) is counted, not named: its part type is not a name.
    const name = names.length < WITHHELD_NAMES_MAX ? plainFilename(channelFilename(rawName, "", "", { mask: maskValues }), maskValues) : "";
    if (name !== "") names.push(name);
  }
  return { text, files, names };
}
