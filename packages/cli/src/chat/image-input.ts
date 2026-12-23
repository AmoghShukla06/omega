import { typedTextOf } from "./tui/paste-collapse.js";
import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename } from "node:path";
import {
  hasGifSignature,
  OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
  supportedImageMime,
  VIEW_IMAGE_MAX_BYTES,
  type BinaryPart,
  type ContentPart,
  type SupportedImageMime,
  type TextPart
} from "@omega/core";

/**
 * Omega chat image input (roadmap Phase Q).
 *
 * Pure helpers that detect image references in a user's typed message and turn them into the
 * multimodal `ContentPart[]` the runtime sends to a vision model. The composer drops the output of
 * {@link buildMultimodalInput} straight into `RunInput.input` (which is `string | ContentPart[]`),
 * so there is NO mapping step: `parts` IS the run input.
 *
 * Content-part shape: this module produces core's exported `ContentPart` union — specifically a
 * `TextPart` (`{ type:"text", text }`) plus, per image, a `BinaryPart` (`{ type:"image", ... }`).
 * It mirrors the established `buildTurnInput` precedent (packages/cli/src/web-command.ts):
 *   - LOCAL file → `{ type:"image", mimeType, data, imageDetail:"original" }` (base64 in `data`; NO `url`). The providers
 *     serialize this into a real vision block — Anthropic as `source:{type:"base64",media_type,data}`
 *     and OpenAI by reconstructing the `data:` URL itself from `mimeType`+`data`. A `data:` URL stuffed
 *     into `url` would BREAK the Anthropic path (its `url` source rejects data: URLs), so we never do that.
 *   - http(s) URL → `{ type:"image", url }` (NO `data`/`mimeType`). The provider fetches the URL; this
 *     module performs NO network I/O.
 */

/** A text content part — re-exported alias of core's `TextPart` for composer convenience. */
export type ChatTextPart = TextPart;
/** An image content part — re-exported alias of core's `BinaryPart` (`type:"image"`). */
export type ImagePart = BinaryPart;
/** The content-part union the composer maps to `RunInput.input` — core's exported `ContentPart`. */
export type ChatContentPart = ContentPart;

/** A detected attachment reference. `value` is the file path (kind "file") or full URL (kind "url"). */
export interface AttachmentRef {
  readonly kind: "file" | "url";
  readonly value: string;
  /** Non-image modalities are explicit so the TUI can check the active model before sending. */
  readonly modality?: Exclude<BinaryPart["type"], "image">;
}

/** Backwards-compatible name for image-only callers. */
export type ImageRef = AttachmentRef;

/** A loaded local attachment: its base name (no directory), MIME type and bytes. */
export interface LocalImageFile {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Buffer;
}

/** Optional controls for bounded local-image loading. */
export interface ImageLoadOptions {
  readonly signal?: AbortSignal;
}

/** Bound provider-side URL fetches and local payload accumulation for one submitted user turn. */
export const CHAT_IMAGE_INPUT_MAX_COUNT = OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN;
/** 12 MB raw expands to at most about 16 MB of base64, with request-envelope headroom. */
export const CHAT_IMAGE_INPUT_MAX_RAW_BYTES = 12_000_000;

/**
 * Durable history must never retain a local path, signed URL, or inlined image payload. Keep the
 * user's cleaned prose and a non-replayable marker instead; the actual image is carried only by the
 * current turn's multimodal input.
 */
export function imageAttachmentHistoryText(cleanedText: string, count: number): string {
  const marker =
    `[${count} image attachment${count === 1 ? "" : "s"} supplied for this turn; ` +
    "image data and source references omitted from retained history]";
  const prose = cleanedText.trim();
  return prose.length > 0 ? `${prose}\n\n${marker}` : marker;
}

/** Keep non-replayable attachment bytes and source references out of durable history. */
export function attachmentHistoryText(cleanedText: string, count: number): string {
  const marker =
    `[${count} attachment${count === 1 ? "" : "s"} supplied for this turn; ` +
    "attachment data and source references omitted from retained history]";
  const prose = cleanedText.trim();
  return prose.length > 0 ? `${prose}\n\n${marker}` : marker;
}

/**
 * Extension → modality/MIME map. Detection and loading share this table so an attachment can never
 * be recognized by the composer and then rejected merely because the loader guessed a different type.
 * Only media and PDF are binary attachments: an `@notes.md` or `@package.json` mention stays text for
 * the sandboxed file-mention reader, which every provider can take.
 */
const ATTACHMENT_BY_EXT: Readonly<Record<string, { readonly modality: BinaryPart["type"]; readonly mimeType: string }>> = {
  ".png": { modality: "image", mimeType: "image/png" },
  ".jpg": { modality: "image", mimeType: "image/jpeg" },
  ".jpeg": { modality: "image", mimeType: "image/jpeg" },
  ".gif": { modality: "image", mimeType: "image/gif" },
  ".webp": { modality: "image", mimeType: "image/webp" },
  ".wav": { modality: "audio", mimeType: "audio/wav" },
  ".mp3": { modality: "audio", mimeType: "audio/mpeg" },
  ".m4a": { modality: "audio", mimeType: "audio/mp4" },
  ".aac": { modality: "audio", mimeType: "audio/aac" },
  ".ogg": { modality: "audio", mimeType: "audio/ogg" },
  ".flac": { modality: "audio", mimeType: "audio/flac" },
  ".mp4": { modality: "video", mimeType: "video/mp4" },
  ".mov": { modality: "video", mimeType: "video/quicktime" },
  ".webm": { modality: "video", mimeType: "video/webm" },
  ".mkv": { modality: "video", mimeType: "video/x-matroska" },
  ".avi": { modality: "video", mimeType: "video/x-msvideo" },
  ".pdf": { modality: "file", mimeType: "application/pdf" }
};

const MIME_BY_EXT: Readonly<Record<string, SupportedImageMime>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp"
};

const IMAGE_EXTS = Object.keys(MIME_BY_EXT);

/** Lowercased extension (including the dot) of a path-or-url, with any query/fragment stripped. */
function extensionOf(pathOrUrl: string): string {
  // Strip query string and fragment before looking at the extension (e.g. `a.png?size=large#x`).
  const bare = pathOrUrl.replace(/[?#].*$/, "");
  const lastDot = bare.lastIndexOf(".");
  const lastSlash = Math.max(bare.lastIndexOf("/"), bare.lastIndexOf("\\"));
  if (lastDot <= lastSlash) {
    return "";
  }
  return bare.slice(lastDot).toLowerCase();
}

/** Return the attachment descriptor for a path or URL, if its extension is supported. */
function attachmentDescriptor(pathOrUrl: string): { readonly modality: BinaryPart["type"]; readonly mimeType: string } | undefined {
  return ATTACHMENT_BY_EXT[extensionOf(pathOrUrl)];
}

function looksLikeImagePath(pathOrUrl: string): boolean {
  return IMAGE_EXTS.includes(extensionOf(pathOrUrl));
}

// http(s) URLs. Captured greedily up to whitespace, then trailing prose punctuation is trimmed below.
const URL_RE = /https?:\/\/[^\s]+/g;
// Clipboard/file-completion paths may contain spaces, quotes, Unicode, or backslashes. The producer
// emits `@${JSON.stringify(path)}`; parsing the JSON string keeps the mention unambiguous without a
// shell-like escaping dialect.
const QUOTED_MENTION_RE = /(?<![^\s])@(\"(?:\\.|[^\"\\])*\")/g;
// `@mention` token: `@` followed by a non-whitespace run (a leading `@path/to/file.pdf`).
const MENTION_RE = /(?<![^\s])@([^\s@]+)/g;
/** Trim trailing prose punctuation that a greedy match may have swallowed (e.g. `report.pdf.` → `report.pdf`). */
function trimTrailingPunct(token: string): string {
  return token.replace(/[.,;:!?)\]}'"]+$/, "");
}

interface ShellToken {
  readonly start: number;
  /** End of the token, including a closing quote but excluding following whitespace. */
  readonly end: number;
  /** End of the quoted portion, when the token starts with a quote. */
  readonly quotedEnd?: number;
  readonly value: string;
}

/**
 * Read terminal-pasted tokens while undoing the quoting used by common drag-and-drop producers.
 * This is intentionally a small path parser rather than a shell parser: it only needs single and
 * double quotes plus escaped whitespace, and it never executes or expands anything. A quote opens
 * only at the start of a token and only when it closes later; anywhere else (`here's`) it is text.
 */
function shellPathTokens(text: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let index = 0;

  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index] ?? "")) index += 1;
    if (index >= text.length) break;

    const start = index;
    const pathStart = text[start] === '"' || text[start] === "'" ? start + 1 : start;
    const windowsPath = /^[A-Za-z]:\\|^\\\\/.test(text.slice(pathStart));
    const value: string[] = [];
    let quote: '"' | "'" | undefined;
    let quotedEnd: number | undefined;

    const append = (character: string) => value.push(character);
    const isWindowsSeparator = (next: string): boolean =>
      windowsPath && next !== " " && next !== "\t" && next !== '"' && next !== "'";

    while (index < text.length) {
      const character = text[index] ?? "";

      if (quote === undefined) {
        if (/\s/.test(character)) break;
        if (index === start && (character === '"' || character === "'") && text.includes(character, index + 1)) {
          quote = character;
          index += 1;
          continue;
        }
        if (character === "\\" && index + 1 < text.length) {
          const next = text[index + 1] ?? "";
          if (isWindowsSeparator(next)) {
            append(character);
            index += 1;
          } else {
            append(next);
            index += 2;
          }
          continue;
        }
        append(character);
        index += 1;
        continue;
      }

      if (character === quote) {
        quote = undefined;
        quotedEnd = index + 1;
        index += 1;
        continue;
      }
      if (quote === '"' && character === "\\" && index + 1 < text.length) {
        const next = text[index + 1] ?? "";
        if (isWindowsSeparator(next)) {
          append(character);
          index += 1;
        } else {
          append(next);
          index += 2;
        }
        continue;
      }
      append(character);
      index += 1;
    }

    const shellToken = { start, end: index, value: value.join("") };
    tokens.push(quotedEnd === undefined ? shellToken : { ...shellToken, quotedEnd });
  }

  return tokens;
}

function isUnambiguousBareLocalPath(value: string): boolean {
  return /^(?:\.{1,2}[\\/]|~[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(value);
}

function detectRefs(
  text: string,
  include: (descriptor: { readonly modality: BinaryPart["type"]; readonly mimeType: string }) => boolean,
): { refs: AttachmentRef[]; cleanedText: string } {
  const refs: AttachmentRef[] = [];
  const consumed: Array<{ start: number; end: number }> = [];
  const isConsumed = (start: number, end: number): boolean => consumed.some((c) => start < c.end && end > c.start);
  /** Attach a ref of a supported, asked-for type; false when it is neither, so the text stays in the prompt. */
  const add = (kind: AttachmentRef["kind"], value: string, start: number, end: number): boolean => {
    const descriptor = attachmentDescriptor(value);
    if (descriptor === undefined || !include(descriptor)) return false;
    refs.push({ kind, value, ...(descriptor.modality !== "image" ? { modality: descriptor.modality } : {}) });
    consumed.push({ start, end });
    return true;
  };

  for (const m of text.matchAll(QUOTED_MENTION_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    let path: unknown;
    try { path = JSON.parse(m[1] ?? ""); } catch { continue; }
    if (typeof path === "string" && path.length > 0 && !isConsumed(start, end)) add("file", path, start, end);
  }

  for (const m of text.matchAll(URL_RE)) {
    const raw = m[0];
    const trimmed = trimTrailingPunct(raw);
    const start = m.index;
    // Only image URLs become attachments; any other link (a page, a README, an mp3) stays in the prose
    // for web_fetch or video_transcript, since providers cannot take a non-image file by URL.
    if (!isConsumed(start, start + raw.length) && trimmed.length > 0 && looksLikeImagePath(trimmed)) add("url", trimmed, start, start + trimmed.length);
  }

  for (const m of text.matchAll(MENTION_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    if (isConsumed(start, end)) continue;
    const value = trimTrailingPunct(m[1] ?? "");
    if (value.length > 0) add("file", value, start, end);
  }

  // 4) Rooted paths pasted by terminals. Unlike ordinary words, these can be quoted or have spaces
  // escaped with backslashes, so parse the whole token before checking its extension. An
  // unrooted name (`logo.png`, `docs/spec.pdf`) is prose, never an attachment — quoted or not, so
  // a quoted sentence (`"look at /tmp/a.png"`) is re-read word by word instead of taken as a path.
  const pending = shellPathTokens(text);
  while (pending.length > 0) {
    const token = pending.shift() as ShellToken;
    if (isConsumed(token.start, token.end)) {
      continue;
    }
    let value = token.value;
    let consumedEnd = token.end;
    // Keep punctuation outside an unquoted path in the prompt (`see ./shot.png.`), while a quoted
    // filename may legitimately contain punctuation at its end.
    if (token.quotedEnd === undefined) {
      while (consumedEnd > token.start) {
        const lastSourceCharacter = text[consumedEnd - 1] ?? "";
        if (!/[.,;:!?)\]}'"]/.test(lastSourceCharacter) || !value.endsWith(lastSourceCharacter)) break;
        value = value.slice(0, -1);
        consumedEnd -= 1;
      }
    }
    if (value.length === 0 || value.startsWith("@") || /^https?:\/\//.test(value)) {
      continue;
    }
    if (isUnambiguousBareLocalPath(value) && add("file", value, token.start, consumedEnd)) {
      continue;
    }
    if (token.quotedEnd !== undefined) {
      const innerStart = token.start + 1;
      pending.unshift(
        ...shellPathTokens(text.slice(innerStart, token.quotedEnd - 1)).map((inner) => ({
          start: inner.start + innerStart,
          end: inner.end + innerStart,
          ...(inner.quotedEnd === undefined ? {} : { quotedEnd: inner.quotedEnd + innerStart }),
          value: inner.value
        }))
      );
    }
  }

  let cleanedText = text;
  if (consumed.length > 0) {
    const sorted = [...consumed].sort((a, b) => a.start - b.start);
    let out = "";
    let cursor = 0;
    for (const span of sorted) {
      if (span.start < cursor) continue;
      out += text.slice(cursor, span.start);
      cursor = span.end;
    }
    out += text.slice(cursor);
    cleanedText = out;
  }
  cleanedText = cleanedText.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+([.,;:!?])/g, "$1").trim();
  return { refs, cleanedText };
}

/**
 * Detect every supported image, audio, video, PDF, or document attachment. `pasted` are the collapsed pastes in
 * `text`: nothing in them is an attachment, and they come back unchanged.
 */
export function detectAttachmentRefs(text: string, pasted: readonly string[] = []): { refs: AttachmentRef[]; cleanedText: string } {
  return detectTypedRefs(text, pasted, () => true);
}

/** Detect image attachments only, retained for image-specific callers. */
export function detectImageRefs(text: string, pasted: readonly string[] = []): { refs: ImageRef[]; cleanedText: string } {
  return detectTypedRefs(text, pasted, (descriptor) => descriptor.modality === "image");
}

function detectTypedRefs(
  text: string,
  pasted: readonly string[],
  include: Parameters<typeof detectRefs>[1],
): { refs: AttachmentRef[]; cleanedText: string } {
  const message = typedTextOf(text, pasted);
  const found = detectRefs(message.typed, include);
  return { refs: found.refs, cleanedText: message.restore(found.cleanedText) };
}

export function detectLocalAttachmentRefs(text: string): readonly AttachmentRef[] {
  return detectAttachmentRefs(text).refs.filter((ref) => ref.kind === "file");
}

export function detectLocalImageAttachmentRefs(text: string): readonly ImageRef[] {
  return detectImageRefs(text).refs.filter((ref) => ref.kind === "file");
}

/** Cheap predicate for the composer to decide whether to take the multimodal path. */
export function hasImageRefs(text: string): boolean {
  return detectImageRefs(text).refs.length > 0;
}

export function hasAttachmentRefs(text: string): boolean {
  return detectAttachmentRefs(text).refs.length > 0;
}

/** Metadata and the descriptor that proved it, retained until the bounded payload read completes. */
interface PreparedLocalImage {
  readonly modality: BinaryPart["type"];
  readonly mimeType: string;
  readonly filePath: string;
  readonly file: Awaited<ReturnType<typeof open>>;
  readonly size: number;
}

function throwIfImageInputAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error("Attachment loading was aborted.");
  error.name = "AbortError";
  throw error;
}

function validateLocalImageSize(filePath: string, size: number, modality: BinaryPart["type"] = "image"): void {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`${modality} file has an invalid byte size: "${filePath}"`);
  }
  if (size > VIEW_IMAGE_MAX_BYTES) {
    throw new Error(
      `${modality} exceeds the ${VIEW_IMAGE_MAX_BYTES}-byte attachment cap: "${filePath}". ` +
      "Choose a smaller file before attaching it."
    );
  }
}

function descriptorForLocalAttachment(filePath: string): { readonly modality: BinaryPart["type"]; readonly mimeType: string } {
  const descriptor = attachmentDescriptor(filePath);
  if (descriptor === undefined) {
    throw new Error(`unsupported attachment extension for "${filePath}" (allowed: ${Object.keys(ATTACHMENT_BY_EXT).join(", ")})`);
  }
  return descriptor;
}

/** Open and validate metadata without allocating or reading the file payload. */
async function prepareLocalImage(
  filePath: string,
  options: ImageLoadOptions = {}
): Promise<PreparedLocalImage> {
  const descriptor = descriptorForLocalAttachment(filePath);
  const label = descriptor.modality === "image" ? "image" : "attachment";
  throwIfImageInputAborted(options.signal);

  // Reject named pipes, sockets, devices, and directories before open(). In particular, a blocking
  // read-only open of a FIFO waits forever for a writer. Symlinks remain supported, but the eventual
  // descriptor is opened nonblocking and fstat'd below so a symlink or path-swap to a FIFO is safe.
  try {
    const pathMetadata = await lstat(filePath);
    throwIfImageInputAborted(options.signal);
    if (!pathMetadata.isFile() && !pathMetadata.isSymbolicLink()) {
      throw new Error(`${label} path is not a regular file: "${filePath}"`);
    }
    if (pathMetadata.isFile()) validateLocalImageSize(filePath, pathMetadata.size, descriptor.modality);
  } catch (err) {
    throwIfImageInputAborted(options.signal);
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`could not read ${label} file "${filePath}": ${reason}`);
  }

  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  } catch (err) {
    throwIfImageInputAborted(options.signal);
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`could not read ${label} file "${filePath}": ${reason}`);
  }

  try {
    throwIfImageInputAborted(options.signal);
    const metadata = await file.stat();
    throwIfImageInputAborted(options.signal);
    if (!metadata.isFile()) {
      throw new Error(`${label} path is not a regular file: "${filePath}"`);
    }
    validateLocalImageSize(filePath, metadata.size, descriptor.modality);
    return { filePath, file, size: metadata.size, modality: descriptor.modality, mimeType: descriptor.mimeType };
  } catch (err) {
    await file.close().catch(() => undefined);
    throwIfImageInputAborted(options.signal);
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`could not read ${label} file "${filePath}": ${reason}`);
  }
}

/**
 * Read a metadata-admitted descriptor with one extra byte to detect post-stat growth. The allocation
 * is capped at `VIEW_IMAGE_MAX_BYTES + 1`; oversized sparse files were already rejected by metadata.
 */
async function readPreparedLocalImage(
  prepared: PreparedLocalImage,
  options: ImageLoadOptions = {}
): Promise<Buffer> {
  throwIfImageInputAborted(options.signal);
  const bytes = Buffer.allocUnsafe(prepared.size + 1);
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      throwIfImageInputAborted(options.signal);
      const result = await prepared.file.read(bytes, offset, bytes.byteLength - offset, null);
      throwIfImageInputAborted(options.signal);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    if (offset > VIEW_IMAGE_MAX_BYTES) {
      throw new Error(
        `${prepared.modality} exceeds the ${VIEW_IMAGE_MAX_BYTES}-byte attachment cap: "${prepared.filePath}". ` +
        "Choose a smaller file before attaching it."
      );
    }
    if (offset !== prepared.size) {
      throw new Error(`${prepared.modality} file changed while it was being read: "${prepared.filePath}"`);
    }
    return bytes.subarray(0, offset);
  } catch (err) {
    throwIfImageInputAborted(options.signal);
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`could not read ${prepared.modality === "image" ? "image" : "attachment"} file "${prepared.filePath}": ${reason}`);
  }
}

async function loadPreparedLocalImagePart(
  prepared: PreparedLocalImage,
  options: ImageLoadOptions = {}
): Promise<ImagePart> {
  const bytes = await readPreparedLocalImage(prepared, options);
  throwIfImageInputAborted(options.signal);
  if (prepared.modality !== "image") {
    return {
      type: prepared.modality,
      mimeType: prepared.mimeType,
      data: bytes.toString("base64"),
      ...(prepared.modality === "file" ? { filename: basename(prepared.filePath) } : {})
    };
  }
  const mimeType = supportedImageMime(bytes);
  if (mimeType === undefined) {
    if (hasGifSignature(bytes)) {
      throw new Error(
        `animated or malformed GIF image is not supported: "${prepared.filePath}". ` +
        "Export a single frame as PNG, JPEG, or WebP."
      );
    }
    throw new Error(`file bytes are not a supported PNG, JPEG, GIF, or WebP image: "${prepared.filePath}"`);
  }
  if (mimeType !== prepared.mimeType) {
    throw new Error(
      `image extension/signature mismatch for "${prepared.filePath}": ` +
      `extension declares ${prepared.mimeType}, bytes are ${mimeType}`
    );
  }
  return { type: "image", mimeType, data: bytes.toString("base64"), imageDetail: "original" };
}

/**
 * Turn one detected ref into an image `ContentPart`. For a URL, pass it straight through as
 * `{ type:"image", url, imageDetail:"original" }` (no fetch — the provider fetches it). For a file,
 * bounded-read and validate its bytes before base64 encoding. Fail-closed: throws a clear Error on an
 * unknown extension, extension/signature mismatch, animated GIF, oversized file, or read failure.
 */
export async function loadAttachmentPart(ref: AttachmentRef, options: ImageLoadOptions = {}): Promise<BinaryPart> {
  throwIfImageInputAborted(options.signal);
  const descriptor = attachmentDescriptor(ref.value);
  if (descriptor === undefined) {
    throw new Error(`unsupported attachment extension for "${ref.value}"`);
  }
  if (ref.kind === "url") {
    return {
      type: descriptor.modality,
      url: ref.value,
      mimeType: descriptor.mimeType,
      ...(descriptor.modality === "image" ? { imageDetail: "original" } : {})
    };
  }
  const prepared = await prepareLocalImage(ref.value, options);
  try {
    return await loadPreparedLocalImagePart(prepared, options);
  } finally {
    await prepared.file.close().catch(() => undefined);
  }
}

export async function loadImagePart(ref: ImageRef, options: ImageLoadOptions = {}): Promise<ImagePart> {
  if (ref.kind === "url") return { type: "image", url: ref.value, imageDetail: "original" };
  const part = await loadAttachmentPart(ref, options);
  if (part.type !== "image") {
    throw new Error(`attachment is ${part.type}, not an image: "${ref.value}"`);
  }
  return part;
}

/**
 * Assemble the multimodal turn input: a text part (the cleaned text) plus one binary part per
 * successfully-loaded ref. Per-ref load failures are collected into `errors` instead of throwing, so
 * one bad path doesn't kill the turn. If NO refs load, `parts` is just the text part. The text part is
 * omitted only when the cleaned text is empty (e.g. a message that was nothing but an attachment).
 */
export async function buildMultimodalInput(
  text: string,
  refs: AttachmentRef[],
  options: ImageLoadOptions = {}
): Promise<{
  parts: ChatContentPart[];
  loaded: number;
  errors: Array<{ ref: string; message: string }>;
  /** Each loaded local file: its base name, MIME type and bytes, in attach order (for the browser upload store). */
  localFiles: LocalImageFile[];
}> {
  throwIfImageInputAborted(options.signal);
  const { cleanedText } = detectAttachmentRefs(text);
  const parts: ChatContentPart[] = [];
  const label = refs.every((ref) => (ref.modality ?? "image") === "image") ? "image" : "attachment";
  const errors: Array<{ ref: string; message: string }> = [];
  const localFiles: LocalImageFile[] = [];

  if (cleanedText.trim().length > 0) {
    parts.push({ type: "text", text: cleanedText });
  }

  if (refs.length > CHAT_IMAGE_INPUT_MAX_COUNT) {
    errors.push({
      ref: "<image-input>",
      message:
        `${label} input count exceeds the ${CHAT_IMAGE_INPUT_MAX_COUNT}-${label} limit ` +
        `(${refs.length} requested); attach fewer ${label}s`
    });
    if (parts.length === 0) parts.push({ type: "text", text: cleanedText });
    return { parts, loaded: 0, errors, localFiles };
  }

  // Open+stat every local ref before reading any payload. The same descriptors are retained for the
  // later reads, so a path swap cannot invalidate the aggregate calculation. Duplicate refs count
  // independently because they create independent provider payloads and serialization cost.
  const preparedByIndex = new Map<number, PreparedLocalImage>();
  let aggregateRawBytes = 0;
  let loaded = 0;
  try {
    for (const [index, ref] of refs.entries()) {
      throwIfImageInputAborted(options.signal);
      if (ref.kind !== "file") continue;
      try {
        const prepared = await prepareLocalImage(ref.value, options);
        preparedByIndex.set(index, prepared);
        aggregateRawBytes += prepared.size;
      } catch (err) {
        throwIfImageInputAborted(options.signal);
        errors.push({ ref: ref.value, message: err instanceof Error ? err.message : String(err) });
      }
    }

    if (aggregateRawBytes > CHAT_IMAGE_INPUT_MAX_RAW_BYTES) {
      errors.push({
        ref: "<image-input>",
        message:
          `${label} input exceeds the ${CHAT_IMAGE_INPUT_MAX_RAW_BYTES}-byte aggregate raw attachment cap ` +
          `(${aggregateRawBytes} bytes requested); attach fewer or smaller ${label}s`
      });
      if (parts.length === 0) parts.push({ type: "text", text: cleanedText });
      return { parts, loaded: 0, errors, localFiles };
    }

    for (const [index, ref] of refs.entries()) {
      throwIfImageInputAborted(options.signal);
      if (ref.kind === "url") {
        try {
          parts.push(await loadAttachmentPart(ref, options));
          loaded += 1;
        } catch (err) {
          throwIfImageInputAborted(options.signal);
          errors.push({ ref: ref.value, message: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      const prepared = preparedByIndex.get(index);
      if (prepared === undefined) continue;
      try {
        const part = await loadPreparedLocalImagePart(prepared, options);
        parts.push(part);
        loaded += 1;
        localFiles.push({ name: basename(ref.value), mimeType: part.mimeType!, bytes: Buffer.from(part.data!, "base64") });
      } catch (err) {
        throwIfImageInputAborted(options.signal);
        errors.push({ ref: ref.value, message: err instanceof Error ? err.message : String(err) });
      }
    }
  } finally {
    for (const prepared of preparedByIndex.values()) {
      await prepared.file.close().catch(() => undefined);
    }
  }

  // Defensive: if cleanedText was empty AND nothing loaded, still return a (empty-string) text part so
  // the run never receives an empty content array.
  if (parts.length === 0) {
    parts.push({ type: "text", text: cleanedText });
  }

  return { parts, loaded, errors, localFiles };
}
