/**
 * file-read-outline.ts — what `file_read` returns for a file too large for one read when the call named no range.
 *
 * The first window of a large source file is mostly imports, and it stays in every later prompt of the turn. In the
 * dogfood coding runs of 2026-12-21, such first windows were 44 of 265 reads but 39% of all characters read, about
 * 39,000 each. An outline (the file's top-level lines with their line numbers) costs a fraction of that and tells the
 * model which range to read next.
 */
import {
  windowFileContent,
  type FileReadWindow,
  type FileReadWindowRequest,
} from "./file-read-window.js";

/** Characters of outline at most, whatever the read's budget: an outline is a map of the file, not its text. */
export const FILE_READ_OUTLINE_CHARS = 8_000;
const OUTLINE_LINE_CHARS = 160;
/** A declaration or heading starts at the left margin; imports and re-exports say nothing about where code lives. */
const OUTLINE_LINE = /^[\p{L}_$@#]/u;
const OUTLINE_SKIP =
  /^(?:import|from|use|package|require)\b|^#include\b|^export\b[^;]*\bfrom\s*["']/u;
const MARKDOWN_HEADING = /^#{1,6}\s/u;

export interface FileReadOutlineRequest extends FileReadWindowRequest {
  /** Return the outline of a file that does not fit one window. Set it only for a read that named no range. */
  readonly outline: boolean;
}

/** A window, or the outline: `text` is then the file's top-level lines, each prefixed with its line number. */
export type FileReadOutlineWindow = FileReadWindow & { readonly outline?: true };

/**
 * {@link windowFileContent}, except that a file that does not fit one window comes back as its outline, unless the
 * window says more: most lines sit at the margin (prose, data), under one in 400 does (one big class), or it is short.
 */
export function readFileWindow(
  content: string,
  request: FileReadOutlineRequest,
): FileReadOutlineWindow {
  const window = windowFileContent(content, request);
  if (!request.outline || !window.truncated || window.text.length <= FILE_READ_OUTLINE_CHARS)
    return window;
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  const markdown = request.path !== undefined && /\.mdx?$/iu.test(request.path);
  const entries: string[] = [];
  lines.forEach((line, index) => {
    if (
      markdown ? MARKDOWN_HEADING.test(line) : OUTLINE_LINE.test(line) && !OUTLINE_SKIP.test(line)
    ) {
      entries.push(`${index + 1}: ${line.slice(0, OUTLINE_LINE_CHARS)}`);
    }
  });
  if (entries.length * 2 > lines.length || entries.length * 400 < lines.length) return window;
  const budget = Math.min(FILE_READ_OUTLINE_CHARS, Math.floor(request.maxChars));
  const shown: string[] = [];
  let used = 0;
  for (const entry of entries) {
    if (used + entry.length + 1 > budget) break;
    shown.push(entry);
    used += entry.length + 1;
  }
  if (shown.length === 0) return window;
  const more =
    shown.length < entries.length
      ? ` It shows ${shown.length} of ${entries.length} such lines; grep for a name to find the rest.`
      : "";
  return {
    text: shown.join("\n"),
    startLine: 1,
    endLine: 0,
    totalLines: window.totalLines,
    truncated: true,
    nextOffset: 1,
    outline: true,
    notice:
      `${request.path ?? "The file"} has ${window.totalLines} lines, more than one read returns, so this is its outline: ` +
      `top-level lines with their line numbers, not the file text.${more} Read the part you need with offset and limit, ` +
      "for example offset=<line> limit=200.",
  };
}
