/**
 * What a person reads before they approve a plugin: every server's whole command, and a yes that counts only after all
 * of it could be read. Nothing is cut or left out. Only secret values are masked, and the text says so. What a terminal
 * would hide, or show as another character, is written as its code point.
 */
import type { InstalledOmegaPlugin } from "@omega/core";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { maskKnownValues, maskSecretShapes } from "./environment-variable-name.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";

type PluginServer = InstalledOmegaPlugin["manifest"]["contributes"]["mcpServers"][number];

const codePoint = (character: string): string =>
  `<U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`;

/** Free text of a plugin (a name, a description) on one line: letters of any language stay, what a terminal hides or obeys does not. */
export function visibleText(text: string): string {
  return regExpReplace(
    text,
    /(?!\ufe0f)[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    codePoint,
  );
}

/** Text of a command or an address: a character that is not plain ASCII may look like another one, so each is written as its code point. */
const exactText = (text: string): string => regExpReplace(text, /[^\x20-\x7e]/gu, codePoint);

/**
 * `text` with secret values masked: the values this process knows, and what has the shape of a key. A shape is judged
 * one run of letters, digits and `_+/=.~%:@-` at a time, so a command written after `TOKEN=` is never hidden as its value.
 */
function maskedValues(text: string): string {
  return regExpReplace(maskKnownValues(text), /[A-Za-z0-9_+/=.~%:@-]+/gu, (run: string) =>
    maskSecretShapes(run),
  );
}

const quoted = (text: string): string =>
  regExpTest(/^(?:[A-Za-z0-9@%+=:,./_-]|\$\{[A-Za-z0-9_.:]+\}|\[redacted\])+$/u, text)
    ? text
    : `'${text.replaceAll("'", "'\\''")}'`;

const inline = (text: string): string => quoted(exactText(maskedValues(text)));

const count = (text: string, part: string): number => text.split(part).length - 1;

/** One value under a label; a value of several lines, as a shell script is, keeps its lines. */
function labelled(label: string, text: string): string[] {
  if (!text.includes("\n")) return [`      ${label}: ${inline(text)}`];
  const lines = maskedValues(text).split("\n");
  return [
    `      ${label}, ${lines.length} lines:`,
    ...lines.map((line) => `        | ${exactText(line)}`),
  ];
}

/** Everything the plugin says this server is started with, one line of the terminal per entry. */
export function pluginServerLines(pluginId: string, server: PluginServer): readonly string[] {
  const command = ownField(server, "command");
  const words = [...(command === undefined ? [] : [command]), ...server.args];
  const lines: string[] = [];
  const name = `    ${pluginId}.${server.name}:`;
  if (command === undefined) {
    lines.push(`${name}  HTTP ${inline(ownField(server, "url") ?? "")}`);
  } else if (words.some((word) => word.includes("\n"))) {
    lines.push(name, ...labelled("program", command));
    for (const [index, word] of server.args.entries())
      lines.push(...labelled(`argument ${index + 1}`, word));
  } else {
    lines.push(`${name}  ${words.map(inline).join(" ")}`);
  }
  for (const [key, value] of Object.entries(server.env))
    lines.push(...labelled(`sets ${exactText(key)}`, value));
  for (const [key, value] of Object.entries(server.headers))
    lines.push(...labelled(`header ${exactText(key)}`, value));
  const given = [
    ...words,
    server.url ?? "",
    ...Object.values(server.env),
    ...Object.values(server.headers),
  ];
  const masked =
    count(lines.join("\n"), REDACTED_PLACEHOLDER) - count(given.join("\n"), REDACTED_PLACEHOLDER);
  if (masked > 0)
    lines.push(
      `      ${masked} secret value${masked === 1 ? " is" : "s are"} not shown above, only ${REDACTED_PLACEHOLDER} in ${masked === 1 ? "its" : "their"} place`,
    );
  return lines;
}

/** The size of the terminal the question is put on. */
export interface PreviewScreen {
  readonly rows: number;
  readonly columns: number;
}

/** `text` as the rows a terminal of `columns` shows; a character that is not plain ASCII counts as two columns. */
function rowsOf(text: string, columns: number): string[] {
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    let row = "";
    let used = 0;
    for (const character of line) {
      const width = character <= "\u007e" ? 1 : 2;
      if (used + width > columns) {
        rows.push(row);
        row = "";
        used = 0;
      }
      row += character;
      used += width;
    }
    rows.push(row);
  }
  return rows;
}

const MORE = (from: number, all: number): string =>
  `-- ${from} of ${all} lines. Enter: read on   q: stop, nothing is installed -- `;

/**
 * Show `text`, then ask `question`. A text longer than the screen comes one screen at a time, and the question only
 * after the last one, so no yes counts before all of it could be read. Anything but `y` or `yes` is a No.
 */
export async function askAfterReading(input: {
  readonly text: string;
  readonly question: string;
  readonly screen: PreviewScreen;
  readonly write: (text: string) => void;
  /** One answer typed after the question is shown; `undefined` for end of input or Ctrl-C. */
  readonly readAnswer: (question: string) => Promise<string | undefined>;
}): Promise<boolean> {
  const columns = Math.max(20, input.screen.columns);
  // One row for the question, and one for the line it was asked on.
  const height = Math.max(3, input.screen.rows - 2);
  const text = input.text.replace(/\n$/u, "");
  const rows = rowsOf(text, columns);
  if (rows.length <= height) {
    input.write(`${text}\n`);
  } else {
    for (let at = 0; at < rows.length; at += height) {
      input.write(`${rows.slice(at, at + height).join("\n")}\n`);
      if (at + height >= rows.length) break;
      for (;;) {
        const answer = (await input.readAnswer(MORE(at + height, rows.length)))
          ?.trim()
          .toLowerCase();
        if (answer === "") break;
        if (answer === undefined || answer === "q" || answer === "n" || answer === "no")
          return false;
      }
    }
  }
  const answer = (await input.readAnswer(input.question))?.trim().toLowerCase();
  return answer === "y" || answer === "yes";
}
