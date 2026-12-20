/**
 * The simple commands of a shell line, as text, for the command-approval rules
 * (`worker-command-approval.ts`).
 *
 * A prefix rule such as `git push` read against the whole line misses `bash -lc 'git push'`,
 * `echo x && git push` and `echo $(git push)`, and an allow rule such as `git status` lets
 * `git status; rm -rf x` through. Grading every simple command closes both: deny and
 * require-approval rules match when ANY command of the line matches, and an allow list must cover
 * EVERY command of the line.
 *
 * It reuses the shell-line guard's lexer and structure parser (`shell-line-lexer.ts`,
 * `shell-line-commands.ts`), which over-approximate: a word that might be a program is treated as
 * one. Pure and synchronous: nothing is expanded against a filesystem or an environment.
 */
import { parseShellEvents } from "./shell-line-commands.js";
import { lexShellLine, type ShellPart, type ShellToken, type ShellWord } from "./shell-line-lexer.js";
import { COMMAND_WRAPPERS, SHELL_PROGRAMS, scanShellInvocation, scanWrapper } from "./shell-line-wrappers.js";

/** The simple commands of a line, split two ways. */
export interface OmegaShellCommandSegments {
  /**
   * Every command text a deny or require-approval rule is matched against: each simple command,
   * the command a wrapper such as `sudo`, `env` or `timeout` starts, and a `bash -c` invocation as
   * well as the commands of its script.
   */
  readonly all: readonly string[];
  /**
   * The commands an allow list must cover: each simple command, with a `bash -c '<literal script>'`
   * replaced by the commands of its script. A `bash -c` whose script is not literal stays as it is,
   * so it must be allowed by name (fail closed).
   */
  readonly leaves: readonly string[];
}

const MAX_DEPTH = 8;

/**
 * Split a shell line into its simple commands.
 *
 * @param line - The command line as a shell would read it.
 * @returns The command texts, in order, deduplicated. Words are shown after quote removal; an
 * expansion is shown as written (`$NAME`, `$(…)`).
 */
export function splitOmegaShellCommandSegments(line: string): OmegaShellCommandSegments {
  const all: string[] = [];
  const leaves: string[] = [];
  collect(lexShellLine(line).tokens, 0, all, leaves);
  return { all: unique(all), leaves: unique(leaves) };
}

/** One simple command of a line, word by word. */
export interface OmegaShellCommandWords {
  /** Each word after quote removal; an expansion is shown as written (`$NAME`, `$(…)`). */
  readonly texts: readonly string[];
  /** Each word's text when it is only literal text (quoted or not), else undefined. */
  readonly literals: readonly (string | undefined)[];
}

/**
 * The same simple commands as {@link splitOmegaShellCommandSegments}, kept as words, so a rule can
 * read an argument as the program receives it: `a' --help'` is one word, never the word `--help`.
 *
 * @param line - The command line as a shell would read it.
 * @returns Every simple command (including those inside substitutions, `bash -c` scripts and after a
 * wrapper), and whether the lexer could not read some part of the line with certainty.
 */
export function omegaShellCommandWords(line: string): {
  readonly commands: readonly OmegaShellCommandWords[];
  readonly anomalies: boolean;
} {
  const commands: OmegaShellCommandWords[] = [];
  const lexed = lexShellLine(line);
  collect(lexed.tokens, 0, [], [], commands);
  return { commands, anomalies: lexed.anomalies.length > 0 };
}

/** The texts of {@link OmegaShellCommandSegments.all}: every simple command of the line. */
export function omegaShellCommandSegments(line: string): readonly string[] {
  return splitOmegaShellCommandSegments(line).all;
}

/**
 * Join an argv into one line a shell reads back as the same words: each word that is not plainly
 * safe is single-quoted.
 *
 * @param argv - Program first, then its arguments.
 * @returns The line, such as `bash -lc 'git push origin'`.
 */
export function formatOmegaShellArgv(argv: readonly string[]): string {
  return argv.map((word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`)).join(" ");
}

function collect(
  tokens: readonly ShellToken[],
  depth: number,
  all: string[],
  leaves: string[],
  commands?: OmegaShellCommandWords[]
): void {
  if (depth > MAX_DEPTH) return;
  for (const event of parseShellEvents(tokens)) {
    if (event.kind !== "command" || event.words.length === 0) {
      if (event.kind === "data" || event.kind === "pattern") collectSubstitutions(event.words, depth, all, leaves, commands);
      continue;
    }
    collectSubstitutions(event.words, depth, all, leaves, commands);
    const texts = event.words.map(renderWord);
    const literals = event.words.map(literalText);
    const segment = texts.join(" ");
    all.push(segment);
    commands?.push({ texts, literals });
    if (!collectInvocation(texts, literals, 0, depth, all, leaves, commands)) leaves.push(segment);
  }
}

/**
 * Follow a shell or wrapper at `start`. Returns true when a shell's literal script replaced the
 * segment for the allow list.
 */
function collectInvocation(
  texts: readonly string[],
  literals: readonly (string | undefined)[],
  start: number,
  depth: number,
  all: string[],
  leaves: string[],
  commands?: OmegaShellCommandWords[]
): boolean {
  const program = baseName(literals[start]);
  if (program === undefined) return false;
  if (SHELL_PROGRAMS.has(program)) {
    const scan = scanShellInvocation(literals, start + 1);
    const script = scan.inlineCommand ?? (scan.command !== undefined ? literals[scan.command] : undefined);
    if (script === undefined) return false;
    collect(lexShellLine(script).tokens, depth + 1, all, leaves, commands);
    return true;
  }
  const wrapper = COMMAND_WRAPPERS[program];
  if (wrapper !== undefined) {
    const scan = scanWrapper(wrapper, literals, start + 1);
    if (scan.program > start) {
      all.push(texts.slice(scan.program).join(" "));
      commands?.push({ texts: texts.slice(scan.program), literals: literals.slice(scan.program) });
      collectInvocation(texts, literals, scan.program, depth, all, [], commands);
    }
    if (scan.split !== undefined) collect(lexShellLine(scan.split).tokens, depth + 1, all, [], commands);
  }
  return false;
}

function collectSubstitutions(
  words: readonly ShellWord[],
  depth: number,
  all: string[],
  leaves: string[],
  commands?: OmegaShellCommandWords[]
): void {
  for (const word of words) {
    for (const part of word.parts) {
      if (part.kind === "command-sub" || part.kind === "process-sub") collect(part.body, depth + 1, all, leaves, commands);
    }
  }
}

function renderWord(word: ShellWord): string {
  return word.parts.map(renderPart).join("");
}

function renderPart(part: ShellPart): string {
  switch (part.kind) {
    case "text":
      return part.text;
    case "param":
      return `$${part.name}`;
    case "complex-param":
      return `\${${part.text}}`;
    case "command-sub":
      return "$(…)";
    case "arith":
      return `$((${part.body}))`;
    case "process-sub":
      return "<(…)";
  }
}

/** The word's text when it is made only of literal text (quoted or not), else undefined. */
function literalText(word: ShellWord): string | undefined {
  let text = "";
  for (const part of word.parts) {
    if (part.kind !== "text") return undefined;
    text += part.text;
  }
  return text;
}

function baseName(program: string | undefined): string | undefined {
  if (program === undefined) return undefined;
  const slash = program.lastIndexOf("/");
  return slash >= 0 ? program.slice(slash + 1) : program;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim() !== ""))];
}
