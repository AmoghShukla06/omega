/**
 * Text from outside Omega (a manifest, a registry, an MCP server, a repository) on a screen that asks for consent.
 *
 * The visible-escape rule is `printableLine` (chat/terminal-text-sanitizer.ts). This file adds only what such a screen also
 * needs: a length, so a long description cannot scroll the command away, a command line whose argument boundaries can be
 * read, and rows that fit the window. Each function takes the text as it came and applies `maskForDisplay` to the whole of
 * it before it changes or cuts anything.
 */
import path from "node:path";
import { printableLine } from "./chat/terminal-text-sanitizer.js";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { regExpMatch, regExpReplace } from "./own-fields.js";

/** The most characters one outside description takes on a consent screen. */
export const CONSENT_TEXT_MAX = 300;

/** The most characters an outside name or id takes on a consent screen, the question line included. */
export const CONSENT_NAME_MAX = 80;

/**
 * An outside name, path or argument as printable text: {@link printableLine}, with a run of spaces written as its length,
 * `[12 spaces]`, so that the gap can be read and cannot push the words after it to the start of a row.
 */
export function printableName(name: string): string {
  return printableLine(
    regExpReplace(maskForDisplay(name), /\p{Zs}{2,}/gu, (run) => `[${run.length} spaces]`),
  );
}

/** A line Omega laid out around outside text, printable: unlike {@link printableName} it keeps the line's spacing. */
export function laidOutLine(line: string): string {
  return printableLine(maskForDisplay(line));
}

/** Outside prose as one line: white space folded, every other unseen character written out, a long text cut with a count. */
export function consentText(text: string, max: number = CONSENT_TEXT_MAX): string {
  const line = printableName(maskForDisplay(text).replace(/\s+/gu, " ").trim());
  return line.length > max
    ? cutForDisplay(line, max, `… (+${line.length - max} more characters)`)
    : line;
}

/**
 * The command a server runs, whole: nothing is cut, folded or dropped. An argument with white space or a quote is quoted, so
 * `-c "a b"` does not read as `-c a b`, and a character the terminal would act on or not show is written out.
 */
export function consentCommandLine(command: string, args: readonly string[]): string {
  const word = (raw: string): string => {
    const text = maskForDisplay(raw);
    return text === "" || /[\s'"]/u.test(text) ? `'${text.replace(/'/gu, `'"'"'`)}'` : text;
  };
  return printableName([command, ...args].map(word).join(" "));
}

/** What a question is about: a heading, then each command on its own line with a short note under it. */
export interface ConsentCommandList {
  /** The prompt commands a plugin adds, one line each, shown above the heading. */
  readonly prompts?: readonly string[];
  readonly heading: string;
  readonly commands: readonly { readonly line: string; readonly note: string }[];
}

/** A terminal's size. Absent, zero or not a whole number is a size Omega does not know. */
export interface ConsentScreen {
  readonly columns?: number | undefined;
  readonly rows?: number | undefined;
}

/** The end of every such question. The answer is typed right after it. */
export const CONSENT_ANSWERS = " [y/N] ";

/** Added to the question itself, so it is on the screen wherever the question is, however small the window. */
export const CONSENT_SCROLL_UP =
  "The commands above may not all be on this screen: scroll up and read them first.";

const known = (size: number | undefined): size is number => Number.isInteger(size) && size! > 0;

/** Starts every row that continues the row above it. A row of outside text without it would read as a line of Omega's. */
const CONTINUES = "\u21b3 ";

/** The width to use for a terminal that does not give its own. */
const USUAL_COLUMNS = 80;

/** The columns of a terminal, or `undefined` for a file, a pipe or a stream that is not a terminal. */
export function terminalColumns(output: object = process.stdout): number | undefined {
  const { isTTY, columns } = output as { readonly isTTY?: boolean; readonly columns?: number };
  if (isTTY !== true) return undefined;
  return known(columns) ? columns : USUAL_COLUMNS;
}

/**
 * The most cells a terminal draws `text` in. Terminals disagree on how wide a character outside ASCII is, so each one
 * counts as two, the widest any of them draws: a row can be shorter than it had to be, never longer than the window.
 */
function cells(text: string): number {
  let count = 0;
  for (const character of text) count += character >= " " && character <= "~" ? 1 : 2;
  return count;
}

const CHARACTERS = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const characters = (text: string): string[] =>
  Array.from(CHARACTERS.segment(text), ({ segment }) => segment);

/** What stands for the middle of a text that {@link textInRows} cut. */
const cutMark = (gone: number): string => `\u2026(+${gone} characters)\u2026`;
const CUT_MARK = /(\u2026\(\+\d+ characters\)\u2026)/u;

/** Omega's own colour codes, which take no cells, and what is between them. */
const COLOUR_OR_TEXT = new RegExp("\\u001b\\[[0-9;]*m|[^\\u001b]+|\\u001b", "gu");

/** A line in the parts that must stay together: a colour code, the mark of a cut, or a character with its marks and joiners if `most` cells hold it. */
function parts(line: string, most: number): { readonly text: string; readonly width: number }[] {
  return (regExpMatch(line, COLOUR_OR_TEXT) ?? []).flatMap((run) =>
    run.startsWith("\u001b[")
      ? [{ text: run, width: 0 }]
      : run
          .split(CUT_MARK)
          .flatMap((part, i) => (i % 2 === 1 ? [part] : characters(part)))
          .flatMap((part) => (cells(part) <= most ? [part] : [...part]))
          .map((text) => ({ text, width: cells(text) })),
  );
}

/**
 * Text already made printable, cut into rows of at most `columns` cells, each continued row marked. A terminal that wraps a
 * long line itself leaves no sign of it, and the words that land at the start of a row then read as a line of their own.
 */
export function wrapOutside(text: string, columns: number | undefined): string {
  return columns === undefined || columns < 5 ? text : inRows(maskForDisplay(text), columns);
}

function inRows(text: string, columns: number): string {
  return text
    .split("\n")
    .map((line) => {
      const indent = line.slice(0, line.length - line.trimStart().length);
      const lead = `${indent.length + 5 <= columns ? indent : ""}${CONTINUES}`;
      let rows = "";
      let column = 0;
      for (const { text, width } of parts(line, columns - lead.length - 1)) {
        if (column + width > columns) {
          rows += `\n${lead}`;
          column = lead.length + 1;
        }
        rows += text;
        column += width;
      }
      return rows;
    })
    .join("\n");
}

/** How many rows {@link wrapOutside} makes of `text`. */
export function outsideRows(text: string, columns: number | undefined): number {
  return wrapOutside(text, columns).split("\n").length;
}

/** What a cut never splits: a character written out, the length of a run of spaces, the mark of a hidden value. */
const WRITTEN_OUT = /(\\u(?:\{[0-9a-f]+\}|[0-9a-f]{4})|\[\d+ spaces\]|\[redacted\])/iu;

/** Printable text in the parts a cut may fall between: {@link WRITTEN_OUT}, or a character with its marks and joiners. */
function pieces(text: string): string[] {
  return text.split(WRITTEN_OUT).flatMap((part, i) => (i % 2 === 1 ? [part] : characters(part)));
}

/** The fewest characters that a cut leaves at each end. With fewer, two different names could look the same. */
const CUT_END = 4;

/** `text` with its middle cut and marked by `mark(how many are gone)`, as long as `fits` allows; `undefined` if none does. */
function cutMiddle(
  text: string,
  least: number,
  mark: (gone: number) => string,
  fits: (shown: string) => boolean,
): string | undefined {
  const all = pieces(text);
  let longest: string | undefined;
  for (let low = least, high = all.length - 2; low <= high; ) {
    const kept = Math.floor((low + high) / 2);
    const end = Math.floor(kept / 2);
    const shown = `${all.slice(0, kept - end).join("")}${mark(all.length - kept)}${all.slice(all.length - end).join("")}`;
    if (fits(shown)) {
      longest = shown;
      low = kept + 1;
    } else {
      high = kept - 1;
    }
  }
  return longest;
}

/** Printable text in at most `rows` rows: whole, or with its middle cut and counted. `undefined` when its ends do not fit. */
export function textInRows(
  text: string,
  columns: number,
  rows: number,
  lead = "",
): string | undefined {
  const fits = (shown: string): boolean =>
    inRows(`${lead}${shown}`, columns).split("\n").length <= rows;
  return fits(text) ? text : cutMiddle(text, 2 * CUT_END, cutMark, fits);
}

/**
 * A folder's path, `written` as printable text, in at most `rows` rows of `columns` cells. A path that is too long loses the middle of what
 * comes before the folder's own name, with `…` in its place. A name that is too long by itself loses its own middle, with
 * a count, so its start and its end are always shown. `undefined` when the rows do not hold even that.
 */
export function folderInRows(
  directory: string,
  columns: number,
  rows: number,
  written: (name: string) => string = printableName,
): string | undefined {
  const text = maskForDisplay(directory);
  const fits = (shown: string): boolean => inRows(shown, columns).split("\n").length <= rows;
  const whole = written(text);
  if (fits(whole)) return whole;
  const above = written(path.dirname(text));
  const name = written(path.basename(text));
  const shortened = cutMiddle(
    above,
    1,
    () => "\u2026",
    (shown) => fits(`${shown}${path.sep}${name}`),
  );
  if (shortened !== undefined) return `${shortened}${path.sep}${name}`;
  const start = above === path.sep ? above : `\u2026${path.sep}`;
  const shown = textInRows(name, columns, rows, start);
  return shown === undefined ? undefined : `${start}${shown}`;
}

/** Lines Omega laid out around outside text, printable and wrapped for the terminal they are printed on. */
export function outsideLines(lines: readonly string[], output?: object): string {
  return wrapOutside(lines.map(laidOutLine).join("\n"), terminalColumns(output));
}

/** A table cell of `width` characters. A longer text ends in `…`. */
export function tableCell(text: string, width: number): string {
  const shown = maskForDisplay(text);
  return shown.length >= width ? `${shown.slice(0, width - 1)}…` : shown.padEnd(width);
}

/** The most rows a terminal this wide can take to draw `text`. A character past the last column starts a new row. */
function drawnRows(text: string, columns: number): number {
  let rows = 0;
  for (const line of text.split("\n")) {
    let column = 0;
    rows += 1;
    for (const character of line) {
      const width = cells(character);
      if (column + width > columns) {
        rows += 1;
        column = 0;
      }
      column += width;
    }
  }
  return rows;
}

/** The list as it is printed. */
export function consentCommandRows(list: ConsentCommandList): string {
  const prompts = list.prompts ?? [];
  const added =
    prompts.length === 0
      ? ""
      : `  Prompt commands queue a normal model turn (plugin code is never loaded):\n${prompts.map((line) => `    ${line}\n`).join("")}\n`;
  return `${added}  ${list.heading}\n${list.commands.map(({ line, note }) => `    ${line}\n      ${note}\n`).join("")}`;
}

/**
 * The list and the question under it, for a screen of this size. Every row from the first prompt command to the typed answer is counted.
 * When they do not all fit, or the size is not known, the question says to scroll up and the start of each command is
 * repeated above it. What was printed before the list does not matter: it scrolls away first.
 */
export function consentQuestion(
  list: ConsentCommandList,
  question: string,
  screen: ConsentScreen,
): { readonly above: string; readonly question: string } {
  const { columns, rows } = screen;
  const width = known(columns) ? columns : USUAL_COLUMNS;
  const body = wrapOutside(consentCommandRows(list), width);
  if (known(columns) && known(rows)) {
    // "yes" and the cursor after it.
    if (drawnRows(`${body}\n${question}${CONSENT_ANSWERS}yes_`, columns) <= rows) {
      return { above: `\n${body}\n`, question };
    }
  }
  const starts = list.commands
    .slice(0, 3)
    .map(({ line }) => wrapOutside(`    ${consentText(line, 200)}\n`, width));
  const more = list.commands.length - starts.length;
  const repeated =
    starts.length === 0
      ? ""
      : `  They start:\n${starts.join("")}${more > 0 ? `    and ${more} more\n` : ""}\n`;
  return {
    above: `\n${body}\n${repeated}`,
    question: `${question} ${CONSENT_SCROLL_UP}`,
  };
}
