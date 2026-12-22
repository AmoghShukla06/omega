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

/**
 * What goes between a list of command lines and its question when the list may not fit the screen: how much there is to
 * scroll back to, and how each command starts. Empty when the list fits.
 */
export function consentOverflowNotice(
  lines: readonly string[],
  screen: { readonly columns?: number | undefined; readonly rows?: number | undefined },
): string {
  const columns = Math.max(20, screen.columns ?? 80);
  const rows = lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / columns)), 0);
  // The heading, blank lines and the question take the rest.
  if (rows <= Math.max(4, (screen.rows ?? 24) - 6)) return "";
  const shown = lines.slice(0, 3).map((line) => `  ${consentText(line, 200)}\n`);
  const more = lines.length - shown.length;
  return `\n  Long: the commands above take ${rows} lines. Scroll up and read them in full before you answer. They start:\n${shown.join("")}${more > 0 ? `  and ${more} more\n` : ""}`;
}
