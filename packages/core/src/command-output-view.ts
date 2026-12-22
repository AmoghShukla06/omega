/**
 * command-output-view.ts — how a command output too long to show is shown, and the shell command that pages the rest.
 *
 * Pure text arithmetic for `command-output-spill.ts`. An over-budget output is shown as its head and its tail, and
 * the omitted span is numbered the way `file_read` numbers lines (split on "\n", 1-based, a trailing newline does not
 * start a line). Each cut falls on a line boundary when one is near enough; a cut that would give up more than half of
 * its share to reach one (a short header line before a long JSON line) falls inside the line instead. The saved copy
 * is the output's prefix that fits a byte cap, ending at a line boundary. The `sed` page starts at the first character
 * the head did not show and stops before it would pass the budget, so the page itself comes back whole.
 */

/**
 * Characters of a `shell` or `terminal_exec` output shown inline by default. With {@link COMMAND_OUTPUT_HEAD_SHARE}
 * the head is 6,000 characters and the tail is 4,000.
 */
export const COMMAND_OUTPUT_DEFAULT_CHARS = 10_000;
/** Default inline budget for command stderr (full output is saved to `.tool-output/`). */
export const COMMAND_STDERR_DEFAULT_CHARS = 4_000;
/** Share of the budget for the head (60% head / 40% tail, where logs put errors and summaries). */
export const COMMAND_OUTPUT_HEAD_SHARE = 0.6;
/** An output this little over budget is shown whole: cutting it would save less than the notice costs. */
export const COMMAND_OUTPUT_MARKER_ALLOWANCE_CHARS = 512;

/** The head and tail {@link viewCommandOutput} shows of an over-budget output, and where the omitted text lies, by character and by `file_read` line. */
export interface CommandOutputView {
  /** The leading text shown. It ends at a line boundary unless the nearest one is more than half its share back. */
  readonly head: string;
  /** The trailing text shown. It starts at a line boundary unless the nearest one is more than half its share in. */
  readonly tail: string;
  /** Index in the output where the omitted text starts (the head's length). */
  readonly omittedStart: number;
  /** Index in the output where the omitted text ends (where the tail starts). */
  readonly omittedEnd: number;
  readonly omittedChars: number;
  /** 1-based line where the omitted text starts: the `offset` that continues with `file_read`. */
  readonly firstOmittedLine: number;
  /** 1-based line where the omitted text ends. */
  readonly lastOmittedLine: number;
  /** Lines as `file_read` counts them. */
  readonly totalLines: number;
}

/**
 * Split an over-budget output into a head and a tail that fit `budget` together, and locate the omitted text by line
 * number exactly as `file_read` numbers lines. Returns undefined when the output should be shown whole.
 */
export function viewCommandOutput(text: string, budget: number): CommandOutputView | undefined {
  const limit = Math.max(0, Math.floor(budget));
  if (text.length <= limit + COMMAND_OUTPUT_MARKER_ALLOWANCE_CHARS) return undefined;
  const headBudget = Math.floor(limit * COMMAND_OUTPUT_HEAD_SHARE);
  const tailBudget = limit - headBudget;
  // The head ends after the last newline inside its share, if that newline is in the share's second half.
  const lastHeadNewline = headBudget > 0 ? text.lastIndexOf("\n", headBudget - 1) : -1;
  const headEnd = lastHeadNewline + 1 >= headBudget / 2 && lastHeadNewline >= 0 ? lastHeadNewline + 1 : headBudget;
  // The tail starts after the first newline inside its share, if that is in the share's first half; a final newline
  // starts no line.
  const tailFloor = text.length - tailBudget;
  const newline = text.indexOf("\n", tailFloor - 1);
  const tailStart = newline >= 0 && newline + 1 < text.length && newline + 1 - tailFloor <= tailBudget / 2
    ? newline + 1
    : tailFloor;
  const firstOmittedLine = 1 + countNewlines(text, 0, headEnd);
  const tailLine = firstOmittedLine + countNewlines(text, headEnd, tailStart);
  return {
    head: text.slice(0, headEnd),
    tail: text.slice(tailStart),
    omittedStart: headEnd,
    omittedEnd: tailStart,
    omittedChars: tailStart - headEnd,
    firstOmittedLine,
    lastOmittedLine: text[tailStart - 1] === "\n" ? tailLine - 1 : tailLine,
    totalLines: tailLine + countNewlines(text, tailStart, text.length) - (text.endsWith("\n") ? 1 : 0)
  };
}

/**
 * The prefix of `text` that fits in `maxBytes` of UTF-8: `text` itself when it fits, else the bytes up to the last
 * line boundary inside the cap, or up to the cap itself when no line ends inside it. A multi-byte character is never
 * split.
 */
export function fitCommandOutputBytes(text: string, maxBytes: number): string {
  const cap = Math.max(0, Math.floor(maxBytes));
  if (Buffer.byteLength(text, "utf8") <= cap) return text;
  // Every character is at least one byte, so the first `cap` characters hold at least `cap` bytes.
  const bytes = Buffer.from(text.slice(0, cap), "utf8");
  let end = cap;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  const newline = bytes.subarray(0, end).lastIndexOf(0x0a);
  return bytes.subarray(0, newline >= 0 ? newline + 1 : end).toString("utf8");
}

/** The number of lines in `text`, counted as `file_read` counts them. */
export function countCommandOutputLines(text: string): number {
  if (text.length === 0) return 0;
  return countNewlines(text, 0, text.length) + (text.endsWith("\n") ? 0 : 1);
}

/** The first `lines` lines of `text`, with their line breaks (all of `text` when it has fewer). */
export function firstCommandOutputLines(text: string, lines: number): string {
  let end = 0;
  for (let line = 0; line < lines; line += 1) {
    const newline = text.indexOf("\n", end);
    if (newline === -1) return text;
    end = newline + 1;
  }
  return text.slice(0, end);
}

/**
 * The shell command that prints the omitted text from the saved copy `saved` at `path`, starting at the first
 * character the head did not show: whole lines with `sed -n 'a,bp'`, as many as fit in `pageChars` and no further
 * than the tail; or, when the head ended inside that line or the line alone is longer than a page, one page of it
 * with `cut -c`.
 */
export function commandOutputShellPage(saved: string, view: CommandOutputView, path: string, pageChars: number): string {
  const file = shellWord(path);
  const page = Math.max(1, Math.floor(pageChars));
  const first = view.firstOmittedLine;
  const lineStart = saved.lastIndexOf("\n", view.omittedStart - 1) + 1;
  const lineEnd = endOfLine(saved, lineStart);
  if (lineStart < view.omittedStart || lineEnd - lineStart > page) {
    const from = view.omittedStart - lineStart + 1;
    return `sed -n '${first}p' ${file} | cut -c ${from}-${from + page - 1}`;
  }
  const stop = Math.min(view.omittedEnd, saved.length);
  let end = lineEnd;
  let last = first;
  while (end < stop) {
    const next = endOfLine(saved, end);
    if (next - view.omittedStart > page) break;
    end = next;
    last += 1;
  }
  return `sed -n '${last === first ? `${first}` : `${first},${last}`}p' ${file}`;
}

function endOfLine(text: string, from: number): number {
  const newline = text.indexOf("\n", from);
  return newline === -1 ? text.length : newline + 1;
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9_./-]+$/u.test(value) ? value : `'${value.replace(/'/gu, `'\\''`)}'`;
}

function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  for (let index = text.indexOf("\n", from); index !== -1 && index < to; index = text.indexOf("\n", index + 1)) count += 1;
  return count;
}
