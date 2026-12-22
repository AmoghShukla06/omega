/**
 * file-read-document.ts — what `file_read` returns for a .docx, .pptx, .xlsx or .pdf file: the document's text
 * through the same line window as any text file (offset, limit, maxChars, lineNumbers, nextOffset), with the
 * document's format and the extraction's warnings. A file whose text cannot be extracted gets a refusal that
 * says why, in the shape of the binary-file refusal, never decoded bytes.
 *
 * Before this, `file_read` refused these files as binary, so an agent read them through a shell converter whose
 * output the shell cut at its head. On LAB rollouts (2026-10-19) every source document went through `read_doc.py`;
 * GLM-5 arms saw the first 20,000 characters and mostly did not page, and Gemini arms re-extracted each one to a
 * file to read it in windows (phase0/IMPROVEMENT-CANDIDATES.md C1 and C11).
 */

import type { JsonObject } from "./types.js";
import { FILE_READ_HARD_CHAR_CAP, windowFileContent } from "./file-read-window.js";
import { documentFormatForPath, extractDocumentText, type DocumentText } from "./document-text.js";

export interface DocumentReadRequest {
  readonly maxChars: number;
  readonly lineNumbers: boolean;
  readonly offset?: number;
  readonly limit?: number;
}

const PREVIEW_CHARS = 2_000;

export function documentFileReadResult(filePath: string, bytes: Uint8Array, request: DocumentReadRequest): JsonObject {
  let document: DocumentText;
  try {
    document = cachedDocumentText(bytes, filePath);
  } catch (error) {
    const format = documentFormatForPath(filePath, bytes);
    const reason = (error instanceof Error ? error.message : String(error)).replace(/^file_read: /u, "");
    return {
      path: filePath,
      ok: false,
      binary: true,
      format,
      bytes: bytes.byteLength,
      error: `${filePath} is a ${format} (${bytes.byteLength} bytes) whose text could not be extracted: ${reason}`,
      evidence: { path: filePath, contentBytes: bytes.byteLength, binaryFormat: format }
    };
  }
  const window = windowFileContent(document.text, {
    maxChars: request.maxChars,
    lineNumbers: request.lineNumbers,
    path: filePath,
    ...(request.offset !== undefined ? { offset: request.offset } : {}),
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
    oversizedLineHint: `Pass a larger maxChars (up to ${FILE_READ_HARD_CHAR_CAP}) to read all of it.`
  });
  return {
    path: filePath,
    format: document.format,
    content: window.text,
    startLine: window.startLine,
    endLine: window.endLine,
    totalLines: window.totalLines,
    truncated: window.truncated,
    ...(window.nextOffset !== undefined ? { nextOffset: window.nextOffset } : {}),
    ...(window.notice !== undefined ? { notice: window.notice } : {}),
    ...(document.warnings.length > 0 ? { warnings: [...document.warnings] } : {}),
    evidence: {
      path: filePath,
      contentPreview: window.text.length <= PREVIEW_CHARS ? window.text : window.text.slice(0, PREVIEW_CHARS),
      contentBytes: Buffer.byteLength(document.text, "utf8"),
      sourceBytes: bytes.byteLength,
      documentFormat: document.format,
      lines: `${window.startLine}-${window.endLine} of ${window.totalLines}`,
      ...(request.lineNumbers ? { lineNumbers: { enabled: true, totalLines: window.totalLines } } : {})
    }
  };
}

// Declared last so the lines above keep their numbers (docs cite them).
//
// A paged read calls file_read once per window, and each call used to extract the whole document again: about
// 27 ms for a 100-page text PDF and 85 ms for one with images, nine times to page through it. The extraction
// depends only on the bytes and the path (format by extension, path in messages), so its result is kept under that
// pair: the path plus the sha256 of the bytes. A file that changed has different bytes and misses. A failed
// extraction is not kept, so it throws again with the same message. The cache keeps the most recently used
// results, at most DOCUMENT_TEXT_CACHE_MAX_ENTRIES of them and DOCUMENT_TEXT_CACHE_MAX_CHARS characters of text
// in all; a text larger than that budget is returned without being kept. The lookup and the insert run in one
// synchronous call, so concurrent reads cannot interleave inside it.
import { createHash } from "node:crypto";

const DOCUMENT_TEXT_CACHE_MAX_ENTRIES = 8;
const DOCUMENT_TEXT_CACHE_MAX_CHARS = 16_000_000; // DOCUMENT_TEXT_MAX_CHARS: the largest text extraction returns fits
const documentTextCache = new Map<string, DocumentText>();
let documentTextCacheChars = 0;

function cachedDocumentText(bytes: Uint8Array, filePath: string): DocumentText {
  const key = `${filePath}\u0000${createHash("sha256").update(bytes).digest("hex")}`;
  const kept = documentTextCache.get(key);
  if (kept !== undefined) {
    documentTextCache.delete(key);
    documentTextCache.set(key, kept);
    return kept;
  }
  const document = extractDocumentText(bytes, filePath);
  if (document.text.length > DOCUMENT_TEXT_CACHE_MAX_CHARS) return document;
  documentTextCache.set(key, document);
  documentTextCacheChars += document.text.length;
  for (const [oldestKey, oldest] of documentTextCache) {
    if (documentTextCache.size <= DOCUMENT_TEXT_CACHE_MAX_ENTRIES && documentTextCacheChars <= DOCUMENT_TEXT_CACHE_MAX_CHARS) break;
    documentTextCache.delete(oldestKey);
    documentTextCacheChars -= oldest.text.length;
  }
  return document;
}
