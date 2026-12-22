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

/** One simple command of a line, as {@link omegaShellCommandWords} reads it. */
export interface OmegaShellCommandWords {
  /** The words after quote removal, each kept whole: `':!x -S'` stays one word. */
  readonly words: readonly string[];
  /**
   * Per word, whether the shell passes it on exactly as shown: literal text with no unquoted glob or
   * brace (`*`, `?`, `[`, `{`), on a line that lexed cleanly.
   */
  readonly exact: readonly boolean[];
}

const MAX_DEPTH = 8;

/** The `NAME=value cmd` entries: text for the rules, but not a command of their own for a words reader. */
const PREFIXED = new WeakSet<OmegaShellCommandWords>();

/**
 * Split a shell line into its simple commands.
 *
 * @param line - The command line as a shell would read it.
 * @returns The command texts, in order, deduplicated. Words are shown after quote removal; an
 * expansion is shown as written (`$NAME`, `$(…)`).
 */
export function splitOmegaShellCommandSegments(line: string): OmegaShellCommandSegments {
  const all: OmegaShellCommandWords[] = [];
  const leaves: OmegaShellCommandWords[] = [];
  collect(lexShellLine(line).tokens, 0, all, leaves);
  return { all: unique(all.map(joinWords)), leaves: unique(leaves.map(joinWords)) };
}

/**
 * The words of each command of {@link OmegaShellCommandSegments.all}, with every word's boundaries
 * kept. A reader that weighs flags must use these: the joined text cannot tell the one argument
 * `':!x -S'` from the two words `:!x` and `-S`. A command with no words (`X=1`, `> f`) is listed
 * too, with none, so the count is every command of the line.
 */
export function omegaShellCommandWords(line: string): readonly OmegaShellCommandWords[] {
  const lexed = lexShellLine(line);
  const all: OmegaShellCommandWords[] = [];
  collect(lexed.tokens, 0, all, []);
  const commands = all.filter((command) => !PREFIXED.has(command));
  if (lexed.anomalies.length === 0) return commands;
  return commands.map(({ words }) => ({ words, exact: words.map(() => false) }));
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

function collect(tokens: readonly ShellToken[], depth: number, all: OmegaShellCommandWords[], leaves: OmegaShellCommandWords[]): void {
  if (depth > MAX_DEPTH) return;
  for (const event of parseShellEvents(tokens)) {
    if (event.kind === "data" || event.kind === "pattern") collectSubstitutions(event.words, depth, all, leaves);
    if (event.kind !== "command") continue;
    // `X=$(…)`, `> $(…)` and a here-document's `$(…)` run their commands too.
    const redirected = event.redirects.flatMap((redirect) => [
      ...(redirect.target !== undefined ? [redirect.target] : []),
      ...(redirect.heredoc !== undefined ? [{ kind: "word" as const, parts: redirect.heredoc }] : [])
    ]);
    collectSubstitutions([...event.assignments, ...event.words, ...redirected], depth, all, leaves);
    if (event.words.length === 0) {
      all.push({ words: [], exact: [] });
      continue;
    }
    const command = { words: event.words.map(renderWord), exact: event.words.map(isExactWord) };
    const literals = event.words.map(literalText);
    all.push(command);
    // `NAME=value cmd` runs cmd with an environment the bare command does not show (`GIT_SSH_COMMAND=…`,
    // `PATH=./bin:$PATH`): list the prefixed command too, so a deny still matches the bare command and an
    // allow must name the prefixed one.
    const prefixed =
      event.assignments.length > 0
        ? { words: [...event.assignments.map(renderWord), ...command.words], exact: [...event.assignments.map(() => false), ...command.exact] }
        : undefined;
    if (prefixed !== undefined) {
      PREFIXED.add(prefixed);
      all.push(prefixed);
    }
    if (!collectInvocation(command, literals, 0, depth, all, leaves) || prefixed !== undefined) leaves.push(prefixed ?? command);
  }
}

/**
 * Follow a shell or wrapper at `start`. Returns true when a shell's literal script replaced the
 * segment for the allow list.
 */
function collectInvocation(
  command: OmegaShellCommandWords,
  literals: readonly (string | undefined)[],
  start: number,
  depth: number,
  all: OmegaShellCommandWords[],
  leaves: OmegaShellCommandWords[]
): boolean {
  const program = baseName(literals[start]);
  if (program === undefined) return false;
  if (SHELL_PROGRAMS.has(program)) {
    const scan = scanShellInvocation(literals, start + 1);
    const script = scan.inlineCommand ?? (scan.command !== undefined ? literals[scan.command] : undefined);
    if (script === undefined) return false;
    collect(lexShellLine(script).tokens, depth + 1, all, leaves);
    return true;
  }
  const wrapper = COMMAND_WRAPPERS[program];
  if (wrapper !== undefined) {
    const scan = scanWrapper(wrapper, literals, start + 1);
    if (scan.program > start) {
      all.push({ words: command.words.slice(scan.program), exact: command.exact.slice(scan.program) });
      collectInvocation(command, literals, scan.program, depth, all, []);
    }
    if (scan.split !== undefined) collect(lexShellLine(scan.split).tokens, depth + 1, all, []);
  }
  return false;
}

function collectSubstitutions(words: readonly ShellWord[], depth: number, all: OmegaShellCommandWords[], leaves: OmegaShellCommandWords[]): void {
  for (const word of words) {
    for (const part of word.parts) {
      if (part.kind === "command-sub" || part.kind === "process-sub") collect(part.body, depth + 1, all, leaves);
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

/**
 * Whether the shell passes the word on as written: literal text with no unquoted glob or brace, and no
 * NUL, which ends a C string, so the program would see less than this text.
 */
function isExactWord(word: ShellWord): boolean {
  return word.parts.every((part) => part.kind === "text" && !part.text.includes("\0") && (part.quoted || !/[*?[{]/.test(part.text)));
}

function baseName(program: string | undefined): string | undefined {
  if (program === undefined) return undefined;
  const slash = program.lastIndexOf("/");
  return slash >= 0 ? program.slice(slash + 1) : program;
}

function joinWords(command: OmegaShellCommandWords): string {
  return command.words.join(" ");
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim() !== ""))];
}
