/** Why a file of a reply did not go out. The first three are the serve caps, `platform_*` are static rules of one platform. */
export type FileNotSentReason =
  | "too_large" | "too_many" | "total_too_large"
  | "platform_type" | "platform_size"
  | "platform_total"
  | "permission" | "upload_refused" | "damaged" | "no_file_support";

/** A file that did not go out, and what the person needs to know about it. */
export interface FileNotSent {
  readonly filename: string; readonly mimeType?: string; readonly bytes?: number; readonly reason: FileNotSentReason;
  /** The platform's display name, for `{Platform}`. */
  readonly platform?: string;
  /** The limit the file was compared with, in bytes. */
  readonly limitBytes?: number;
  /** What the platform accepts, for `platform_type`. */
  readonly accepted?: string;
}

const KIB = 1024, MIB = KIB * 1024;

/**
 * A size with base 1024 and the labels bytes, KB and MB. One decimal below 10, or when the size is within 10% of `nearLimit`
 * (so 21 MiB against a 20 MiB limit reads `21.0 MB`, not `21 MB`).
 */
export function formatFileSize(bytes: number, nearLimit?: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 bytes";
  if (bytes < KIB) return bytes === 1 ? "1 byte" : `${Math.round(bytes)} bytes`;
  const unit = bytes < MIB ? "KB" : "MB", value = bytes / (bytes < MIB ? KIB : MIB);
  const near = nearLimit !== undefined && nearLimit > 0 && Math.abs(bytes - nearLimit) <= nearLimit * 0.1;
  const text = near ? value.toFixed(1) : value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
  return `${text} ${unit}`;
}

const TYPE_LABELS: Readonly<Record<string, string>> = Object.freeze(Object.assign(Object.create(null) as Record<string, string>, {
  "image/png": "PNG image", "image/jpeg": "JPEG image", "image/gif": "GIF image", "image/webp": "WebP image",
  "application/pdf": "PDF document", "application/zip": "ZIP archive",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "Word document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "Excel spreadsheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "PowerPoint presentation",
  "text/plain": "text file", "text/csv": "CSV file", "text/markdown": "Markdown file", "application/json": "JSON file", "video/mp4": "MP4 video"
}));
/** A person-readable name for a MIME type: `PDF document`, `PNG image`, `file` when it is unknown. */
export function fileTypeLabel(mimeType: string): string {
  const type = typeof mimeType === "string" ? mimeType.split(";", 1)[0]!.trim().toLowerCase() : "";
  return TYPE_LABELS[type] ?? (type.startsWith("audio/") ? "audio file" : "file");
}

const SIZE_REASONS: ReadonlySet<FileNotSentReason> = new Set(["too_large", "total_too_large", "platform_size", "platform_total"]);
const lim = (item: FileNotSent) => item.limitBytes !== undefined ? formatFileSize(item.limitBytes) : undefined;

// `retry` words the offer for a file the platform refused without saying why: `this` for a one-file notice, `those` when a list
// holds several such files, `named` when a list holds one among other refusals.
function whyAndNext(item: FileNotSent, retry: "this" | "those" | "named" = "this"): { why: string; next: string } {
  const platform = item.platform ?? "this chat", limit = lim(item);
  switch (item.reason) {
    case "too_large": return { why: `It is over this app's ${limit === undefined ? "" : `${limit} `}limit for one file`, next: "Ask me for a smaller or split copy." };
    case "too_many": return { why: "This app sends at most 10 files in one reply", next: "Ask me for the rest in another message." };
    case "total_too_large": return { why: `This app sends at most ${limit ?? "25 MB"} of files in one reply`, next: "Ask me to send it in a separate message." };
    // Without `accepted` or `limitBytes` the platform refused the file at upload time (WhatsApp says why): that is what is said.
    case "platform_type": return item.accepted === undefined ? { why: `${item.platform ?? "This chat"} rejected it as an unsupported file type`, next: "Ask me to put the content here as text." }
      : { why: `This app sends only ${item.accepted} in ${platform}`, next: "Ask me to put the content here as text." };
    case "platform_size": return limit === undefined ? { why: `${item.platform ?? "This chat"} rejected it as too large`, next: "Ask me for a smaller or split copy." }
      : { why: `It is over this app's ${limit} limit for images in ${platform}`, next: "Ask me for a smaller image." };
    case "platform_total": return { why: `This app attaches at most ${limit ?? "20 MB"} of files to one ${platform} email`, next: "Ask me to send it in a separate email." };
    case "permission": return { why: `This ${platform} app is not allowed to upload files`, next: "Ask an admin to allow file uploads, or ask me to put the content here as text." };
    // The platform did not say why it refused the file, so the next step offers that file again, not another format.
    case "upload_refused": return { why: `${platform} could not accept this file`,
      next: retry === "those" ? "Ask me to send just those files again." : retry === "this" ? "Ask me to send just this file again." : `Ask me to send just ${linkSafeName(item.filename)} again.` };
    case "damaged": return { why: "The file data was damaged", next: "Ask me to make it again." };
    default: return { why: "This chat cannot receive files from this app", next: "Ask me to put the content here as text." };
  }
}
// After NFKC, U+2024, U+FE52 and U+FF0E read `.`, U+FF61 reads U+3002, and the fullwidth slash and colon read `/` and `:`. The
// remaining dot-like characters are U+3002 and U+FF61, and the slash-like ones U+2215, U+2044 and U+29F8.
const LINK_BREAKS = new RegExp([
  // A dot-like or slash-like character between two non-space characters (this also breaks every `://`). Space is Unicode
  // White_Space: a format character such as U+FEFF, which `\\s` counts as a space, counts as a character here.
  "(?<=\\P{White_Space})(?=[.\\u3002\\uff61/\\u2215\\u2044\\u29f8]\\P{White_Space})",
  // The colon after a scheme word, and the dot after `www`, wherever they sit.
  "(?<=(?:^|[^\\p{L}\\p{N}])(?:https?|hxxps?|ftp|mailto))(?=:)",
  "(?<=(?:^|[^\\p{L}\\p{N}])www)(?=[.\\u3002\\uff61])"
].join("|"), "giu");
/**
 * A file name as text a chat client does not auto-link. The name is NFKC-normalized first, so lookalike dots, slashes and
 * colons read as their ASCII forms, then a zero-width space (U+200B) goes before every dot-like and slash-like character that
 * sits between two non-space characters, before the colon of `http`, `https`, `hxxp`, `hxxps`, `ftp` and `mailto`, and before the dot of
 * `www`. Slack, Teams, Telegram, WhatsApp and Gmail link by pattern and have no per-message escape. The visible characters stay
 * as they are (after NFKC), and the result does not end in a zero-width space. The Not attached notice and the notice for a
 * failed or cancelled run both use it.
 */
export function linkSafeName(name: string): string {
  return (typeof name === "string" ? name : "").normalize("NFKC").replace(LINK_BREAKS, "\u200b").replace(/(?<!\u200b)\u200b+$/u, "");
}

function describeFile(item: FileNotSent): string {
  const label = fileTypeLabel(item.mimeType ?? ""), name = linkSafeName(item.filename);
  return SIZE_REASONS.has(item.reason) && item.bytes !== undefined ? `${name} (${label}, ${formatFileSize(item.bytes, item.limitBytes)})` : `${name} (${label})`;
}

/**
 * The notice for files that did not go out: one sentence for one file, a count line and one line each for several. Empty for none.
 * One file refused for its type (`platform_type`) says it was not attached and why, then offers to paste its content:
 * `I couldn't attach <name>: <why>. Want me to paste its content here as text?` (a why that starts with "This " is lower-cased
 * there, a platform name keeps its capital). Every other notice starts with `Not attached:`. A file the platform refused without
 * saying why (`upload_refused`) gets an offer to send just that file again (`Ask me to send just those files again.` for several).
 */
export function fileNotSentNotice(items: readonly FileNotSent[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) {
    const item = items[0]!, { why, next } = whyAndNext(item);
    if (item.reason === "platform_type") {
      return `I couldn't attach ${linkSafeName(item.filename)}: ${why.startsWith("This ") ? `t${why.slice(1)}` : why}. Want me to paste its content here as text?`;
    }
    return `Not attached: ${describeFile(item)}. ${why}. ${next}`;
  }
  const retry = items.filter(item => item.reason === "upload_refused").length > 1 ? "those" : "named";
  const nexts: string[] = [], lines = items.map(item => {
    const { why, next } = whyAndNext(item, retry); if (!nexts.includes(next)) nexts.push(next);
    return `- ${describeFile(item)}: ${why}`;
  });
  return [`Not attached: ${items.length} files.`, ...lines, nexts.join(" ")].join("\n");
}

/** The text and the notice: the notice after the text when some file of the reply goes out, before it when none does. Empty parts are dropped. */
export function withNotSentNotice(text: string, notice: string, anySent: boolean): string {
  return (anySent ? [text, notice] : [notice, text]).filter(part => part !== "").join("\n\n");
}

const words = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/**
 * A sentence that hands over a definite thing, as an agent introduces the files it returns: it opens with `Here is`, `Here's` or
 * `Here are` followed by `the`, `your`, `this`, `these`, `those`, `both` or `all`, and holds no colon, semicolon or dash (each
 * introduces content written inline, as in `Here is your result \u2014 queue depth fell by 30%.`). `Here is a summary of the report.`
 * is not one.
 */
const PRESENTS = /^\s*here(?:\s+is|\s+are|['\u2019]s)\s+(?:the|your|this|these|those|both|all)\b(?![^]*(?:[:;\u2013\u2014]|\s-\s))[^]*$/i;
/**
 * Drops the one sentence of `text` that claims a file that was not attached is attached: it names a refused file (by file name or
 * by its title) and says "attached" or hands it over (`Here is the ...`), or it is the only such sentence when exactly one file
 * was refused (so `Here is the export and its chart.` goes when the export was refused). When more than one sentence qualifies,
 * or none does, the text is returned as given.
 */
export function dropAttachedClaim(text: string, refused: readonly Pick<FileNotSent, "filename">[]): string {
  if (refused.length === 0 || text === "") return text;
  const sentences = text.split(/(?<=\n)/).flatMap(line => line.match(/[\s\S]+?(?:[.!?]+(?=\s|$)|$)\s*/g) ?? [line]);
  const claims = sentences.map((sentence, index) => ({ sentence, index })).filter(entry => /\battach(?:ed|ment|ments)?\b/i.test(entry.sentence) || PRESENTS.test(entry.sentence));
  const names = refused.map(item => item.filename).filter(name => name !== "").flatMap(name => {
    const title = name.replace(/\.[A-Za-z0-9]{1,5}$/, "");
    return [words(name), words(title)].filter(value => value !== "");
  });
  const named = claims.filter(entry => { const spoken = words(entry.sentence); return names.some(name => spoken.includes(name)); });
  const hit = named.length > 0 ? named : refused.length === 1 ? claims : [];
  if (hit.length !== 1) return text;
  return sentences.filter((_, index) => index !== hit[0]!.index).join("").trim();
}

/** The not-sent notice for one file: a damaged file by default, or a file over a size limit when `reason` is `"too large"`. Deprecated; use {@link fileNotSentNotice}. Kept so existing imports keep working. @deprecated */
export function fileNotSentLine(filename: string, reason?: "too large"): string {
  return fileNotSentNotice([{ filename, reason: reason === undefined ? "damaged" : "too_large" }]);
}
