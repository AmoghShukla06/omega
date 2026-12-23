import { BINARY_TYPES, channelFilename, contentParts, foldedAndMasked, maskedAgain, ownDataField } from "@omega/core/run-output-files";
import { linkSafeName } from "@omega/gateway";
import { studioOutputTruncationOf } from "@omega/studio-protocol";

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

/** A fence line as the gateway's Markdown formatters read one: up to three spaces, then three or more backticks or tildes. */
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,}(?!~))([^`]*)$/;

/**
 * The line that closes a fenced code block `text` leaves open at its end, read by the gateway formatters' rule (a closing line
 * has the opening's character, at least as many, then only spaces); undefined when every block is closed.
 */
export function openFence(text: string): string | undefined {
  let open: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (open === undefined) { open = FENCE_LINE.exec(line)?.[1]; continue; }
    const body = line.trimStart();
    let count = 0;
    while (body[count] === open[0]) count += 1;
    if (count >= open.length && body.slice(count).trim() === "") open = undefined;
  }
  return open;
}

/** Every field core's `runOutputToJson` can write; the last two only when they apply. */
const RECORD_FIELDS = new Set(["id", "agentId", "sessionId", "traceId", "content", "toolResults", "learningItems", "memoriesWritten", "outputTruncation", "guardrails"]);
/**
 * The answer in an agent step's output record, as content parts. Core's `runOutputToJson` writes that record: the run's ids, its
 * `content` and tool results, and counts of learning items and written memories. The ids are the runtime's, so a chat reply shows
 * the answer alone. Every field core always writes must be there and no other, so an object a workflow returns on purpose, also a
 * record with a field added, is undefined here and keeps its JSON text. An answer with no text gives an empty text part, which each channel handles as it does an empty output.
 * A part a reply cannot show (a search result) is left out. An answer cut at a length limit ends with a line that says so, after a
 * code block the cut left open is closed.
 */
function agentStepContent(output: unknown): readonly unknown[] | undefined {
  const all = (keys: readonly string[], type: string) => keys.every(key => typeof ownDataField(output, key) === type);
  if (!all(["id", "agentId", "sessionId", "traceId"], "string") || !all(["learningItems", "memoriesWritten"], "number")) return undefined;
  if (Object.keys(output as object).some(key => !RECORD_FIELDS.has(key))) return undefined;
  const content = ownDataField(output, "content");
  if (!Array.isArray(ownDataField(output, "toolResults")) || (typeof content !== "string" && !Array.isArray(content))) return undefined;
  const parts = typeof content === "string" ? [{ type: "text", text: content.trim() === "" ? "" : content }] : content.filter(part => contentParts([part]) !== undefined);
  const text = parts.map(part => ownDataField(part, "text") ?? "").join("\n\n"), cut = cutLine(output), fence = openFence(text);
  if (cut !== undefined && text.trim() !== "") parts.push(...(fence === undefined ? [] : [{ type: "text", text: fence }]), { type: "text", text: cut });
  return parts.length > 0 ? parts : [{ type: "text", text: "" }];
}
/** What a record's truncation marker says under the answer, in the words Studio's chat uses; undefined for a whole answer. */
function cutLine(output: unknown): string | undefined {
  const cut = studioOutputTruncationOf(ownDataField(output, "outputTruncation"));
  if (cut === undefined) return undefined;
  return cut.reason === "byte_limit" ? `Output cut at ${cut.limitBytes} bytes (of ${cut.originalBytes})` : "Cut at the model's output limit.";
}

/** How a generated team ends the agent id of each member: the team run's id and the member's place. */
const TEAM_RUN_SUFFIX = /:team_[0-9a-f-]{36}:[0-9]+$/;
/**
 * The answer to send, as content parts, when the output is an agent step's record, or the `{ inputs: [...] }` a join of parallel
 * steps gives and every input is such a record. Joined answers keep the order of the inputs, each under its agent's id in bold (a
 * generated team's without the team run's id); an agent with no answer is not named. Any other output is undefined here.
 */
export function agentAnswer(output: unknown): readonly unknown[] | undefined {
  const own = agentStepContent(output);
  if (own !== undefined) return own;
  const inputs = ownDataField(output, "inputs");
  if (!Array.isArray(inputs) || inputs.length === 0 || Object.keys(output as object).length !== 1) return undefined;
  const answers = inputs.map(input => agentStepContent(input));
  if (answers.includes(undefined)) return undefined;
  return answers.flatMap((parts, index) => {
    const name = (ownDataField(inputs[index], "agentId") as string).replace(TEAM_RUN_SUFFIX, "");
    return parts!.some(part => ownDataField(part, "text") !== "") ? [{ type: "text", text: `**${name}**` }, ...parts!] : parts!;
  });
}
