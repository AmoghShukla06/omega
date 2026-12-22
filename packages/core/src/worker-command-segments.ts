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
  if (lexed.anomalies.length === 0) return all;
  return all.map(({ words }) => ({ words, exact: words.map(() => false) }));
}

/** One simple command of a line, word by word, after bash's brace expansion (`d{e,}ploy` is `deploy`). */
export interface OmegaShellCommandWordDetails {
  /** Each word after quote removal; an expansion is shown as written (`$(…)`), a parameter as `${NAME}` (`$a'b'` is `${a}b`). */
  readonly texts: readonly string[];
  /**
   * Each word's text when it is only literal text (quoted or not), else undefined: a word with an
   * expansion, an unquoted glob character (`*`, `?`, `[`: its files decide the words) or a brace
   * sequence (`{a..z}`).
   */
  readonly literals: readonly (string | undefined)[];
  /** Whether each word holds an unquoted expansion that bash splits into words: `c='omega deploy'; $c` runs two. */
  readonly splits: readonly boolean[];
  /**
   * The command's leading `NAME=value` words, after quote removal (a line's bare `c='…'` is a command of only these). A
   * `for NAME in …` loop is a command of one `NAME=word` per word of its list.
   */
  readonly assignments: readonly string[];
}

/**
 * The same simple commands as {@link splitOmegaShellCommandSegments}, kept as words, so a rule can
 * read an argument as the program receives it: `a' --help'` is one word, never the word `--help`.
 *
 * @param line - The command line as a shell would read it.
 * @returns Every simple command (including those inside substitutions, `bash -c` scripts and after a
 * wrapper), and whether the lexer could not read some part of the line with certainty.
 */
export function omegaShellCommandWordDetails(line: string): {
  readonly commands: readonly OmegaShellCommandWordDetails[];
  readonly anomalies: boolean;
} {
  const commands: OmegaShellCommandWordDetails[] = [];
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
  all: OmegaShellCommandWords[],
  leaves: OmegaShellCommandWords[],
  commands?: OmegaShellCommandWordDetails[]
): void {
  if (depth > MAX_DEPTH) return;
  for (const event of parseShellEvents(tokens)) {
    if (event.kind === "for") {
      // The list's substitutions run now, and each of its words is a value of the loop's variable.
      collectSubstitutions(event.words ?? [], depth, all, leaves, commands);
      const values = commandWords(event.words ?? []).texts;
      if (values.length > 0) commands?.push({ texts: [], literals: [], splits: [], assignments: values.map((value) => `${event.name}=${value}`) });
      continue;
    }
    if (event.kind === "data" || event.kind === "pattern") collectSubstitutions(event.words, depth, all, leaves, commands);
    if (event.kind !== "command") continue;
    // `X=$(…)`, `> $(…)` and a here-document's `$(…)` run their commands too.
    const redirected = event.redirects.flatMap((redirect) => [
      ...(redirect.target !== undefined ? [redirect.target] : []),
      ...(redirect.heredoc !== undefined ? [{ kind: "word" as const, parts: redirect.heredoc }] : [])
    ]);
    collectSubstitutions([...event.assignments, ...event.words, ...redirected], depth, all, leaves, commands);
    if (event.words.length === 0) {
      // An assignment's value is text a later word may run (`c='omega deploy'; $c`).
      if (event.assignments.length > 0) commands?.push(commandWords([], event.assignments));
      all.push({ words: [], exact: [] });
      continue;
    }
    const command = { words: event.words.map(renderWord), exact: event.words.map(isExactWord) };
    all.push(command);
    commands?.push(commandWords(event.words, event.assignments));
    if (!collectInvocation(event.words, command, 0, depth, all, leaves, commands)) leaves.push(command);
  }
}

/**
 * Follow a shell or wrapper at `start`. Returns true when a shell's literal script replaced the
 * segment for the allow list.
 */
function collectInvocation(
  words: readonly ShellWord[],
  command: OmegaShellCommandWords,
  start: number,
  depth: number,
  all: OmegaShellCommandWords[],
  leaves: OmegaShellCommandWords[],
  commands?: OmegaShellCommandWordDetails[]
): boolean {
  const literals = words.map(literalText);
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
      all.push({ words: command.words.slice(scan.program), exact: command.exact.slice(scan.program) });
      commands?.push(commandWords(words.slice(scan.program)));
      collectInvocation(words, command, scan.program, depth, all, [], commands);
    }
    if (scan.split !== undefined) collect(lexShellLine(scan.split).tokens, depth + 1, all, [], commands);
  }
  return false;
}

function collectSubstitutions(
  words: readonly ShellWord[],
  depth: number,
  all: OmegaShellCommandWords[],
  leaves: OmegaShellCommandWords[],
  commands?: OmegaShellCommandWordDetails[]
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

/** One character of a word's literal text (`special` when unquoted), or an expansion. */
type Atom = { readonly kind: "char"; readonly char: string; readonly special: boolean } | Exclude<ShellPart, { kind: "text" }>;

/** More words than this from one word's braces leaves that word unknown rather than expanded. */
const MAX_BRACE_WORDS = 256;
const BRACE_SEQUENCE = /^(?:-?\d+\.\.-?\d+|[A-Za-z]\.\.[A-Za-z])(?:\.\.-?\d+)?$/;

/**
 * The words a command receives once bash has expanded braces: `omega {deploy,}` runs `omega deploy`.
 * A word is literal only when nothing else can change it: no expansion, no unquoted glob character
 * and no brace sequence.
 */
function commandWords(words: readonly ShellWord[], assignments: readonly ShellWord[] = []): OmegaShellCommandWordDetails {
  const texts: string[] = [];
  const literals: (string | undefined)[] = [];
  const splits: boolean[] = [];
  for (const word of words) {
    const atoms = word.parts.flatMap((part): Atom[] => part.kind !== "text" ? [part]
      : part.text === "" ? [{ kind: "char", char: "", special: false }]
      : [...part.text].map((char) => ({ kind: "char", char, special: !part.quoted })));
    const expanded: Atom[][] = [];
    const exact = expandBraces(atoms, expanded) && expanded.length <= MAX_BRACE_WORDS;
    for (const result of exact ? expanded : [atoms]) {
      // An unquoted empty alternative is no word at all: `{omega,} deploy` is `omega deploy`.
      if (result.length === 0) continue;
      texts.push(result.map((atom) => (atom.kind === "char" ? atom.char : bracedPart(atom))).join(""));
      const literal = exact && !isGlob(result) && result.every((atom) => atom.kind === "char");
      literals.push(literal ? result.map((atom) => (atom.kind === "char" ? atom.char : "")).join("") : undefined);
      splits.push(result.some(splitsWord));
    }
  }
  return { texts, literals, splits, assignments: assignments.map((word) => word.parts.map(bracedPart).join("")) };
}

/** A part as {@link renderPart} shows it, but a parameter keeps its braces: `$a'eploy'` is `${a}eploy`, not `$aeploy`. */
function bracedPart(part: ShellPart): string {
  return part.kind === "param" ? `\${${part.name}}` : renderPart(part);
}

/** An unquoted expansion whose text bash splits into words; `$?`, `$#`, `$$`, `$!`, `$-` and `$((…))` are never more than one. */
function splitsWord(atom: Atom): boolean {
  if (atom.kind === "param") return !atom.quoted && !/^[?#$!-]$/.test(atom.name);
  return (atom.kind === "complex-param" || atom.kind === "command-sub") && !atom.quoted;
}

/** An unquoted `*` or `?`, or an unquoted `[` with a `]` after it: bash matches the word against files. */
function isGlob(atoms: readonly Atom[]): boolean {
  return atoms.some((atom, index) => atom.kind === "char" && atom.special && (atom.char === "*" || atom.char === "?"
    || (atom.char === "[" && atoms.slice(index + 1).some((next) => next.kind === "char" && next.char === "]"))));
}

/** Bash brace expansion of one word into `out`; false when a sequence (`{a..z}`) or the size cap stops it. */
function expandBraces(atoms: readonly Atom[], out: Atom[][]): boolean {
  if (out.length > MAX_BRACE_WORDS) return false;
  const is = (index: number, char: string): boolean => {
    const atom = atoms[index];
    return atom?.kind === "char" && atom.special && atom.char === char;
  };
  for (let open = 0; open < atoms.length; open += 1) {
    if (!is(open, "{")) continue;
    const bounds = [open];
    let depth = 0;
    let close = -1;
    for (let index = open + 1; index < atoms.length && close < 0; index += 1) {
      if (is(index, "{")) depth += 1;
      else if (is(index, "}") && depth > 0) depth -= 1;
      else if (is(index, "}")) close = index;
      else if (depth === 0 && is(index, ",")) bounds.push(index);
    }
    if (close < 0) continue;
    if (bounds.length === 1) {
      const inner = atoms.slice(open + 1, close);
      if (inner.every((atom) => atom.kind === "char" && atom.special) && BRACE_SEQUENCE.test(inner.map((atom) => (atom.kind === "char" ? atom.char : "")).join(""))) return false;
      continue;
    }
    bounds.push(close);
    for (let index = 0; index + 1 < bounds.length; index += 1) {
      const word = [...atoms.slice(0, open), ...atoms.slice(bounds[index]! + 1, bounds[index + 1]), ...atoms.slice(close + 1)];
      if (!expandBraces(word, out)) return false;
    }
    return true;
  }
  out.push([...atoms]);
  return true;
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
