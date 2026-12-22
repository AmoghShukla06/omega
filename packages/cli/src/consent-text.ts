/**
 * Text from outside Omega (a manifest, a registry, an MCP server, a repository) on a screen that asks for consent.
 *
 * The one-line, visible-escape rule is `printableName` (chat/terminal-text-sanitizer.ts), the same one the directory-trust
 * preview uses. This file adds only what such a screen also needs: a length, so a long description cannot scroll the
 * command away, and a command line whose argument boundaries can be read.
 */
import { printableName } from "./chat/terminal-text-sanitizer.js";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";

/** The most characters one outside description takes on a consent screen. */
export const CONSENT_TEXT_MAX = 300;

/** The most characters an outside name or id takes on a consent screen, the question line included. */
export const CONSENT_NAME_MAX = 80;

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
  return printableName(maskForDisplay([command, ...args].map(word).join(" ")));
}

/** What a question is about: a heading, then each command on its own line with a short note under it. */
export interface ConsentCommandList {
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

/**
 * The most rows a terminal this wide can take to draw `text`. A character past the last column starts a new row. Terminals
 * disagree on how wide a character outside ASCII is, so each one counts as two cells, the widest any of them draws; the
 * answer can be too high for such text, never too low.
 */
function drawnRows(text: string, columns: number): number {
  let rows = 0;
  for (const line of text.split("\n")) {
    let column = 0;
    rows += 1;
    for (const character of line) {
      const width = character >= " " && character <= "~" ? 1 : 2;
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
  return `  ${list.heading}\n${list.commands.map(({ line, note }) => `    ${line}\n      ${note}\n`).join("")}`;
}

/**
 * The list and the question under it, for a screen of this size. Every row from the heading to the typed answer is counted.
 * When they do not all fit, or the size is not known, the question says to scroll up and the start of each command is
 * repeated above it. What was printed before the heading does not matter: it scrolls away first.
 */
export function consentQuestion(
  list: ConsentCommandList,
  question: string,
  screen: ConsentScreen,
): { readonly above: string; readonly question: string } {
  const body = consentCommandRows(list);
  const { columns, rows } = screen;
  if (known(columns) && known(rows)) {
    // "yes" and the cursor after it.
    if (drawnRows(`${body}\n${question}${CONSENT_ANSWERS}yes_`, columns) <= rows) {
      return { above: `\n${body}\n`, question };
    }
  }
  const starts = list.commands.slice(0, 3).map(({ line }) => `    ${consentText(line, 200)}\n`);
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
