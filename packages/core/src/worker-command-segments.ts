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
import { COMMAND_WRAPPERS, isShellProgram, readsLinesLikeBash, scanShellInvocation, scanWrapper } from "./shell-line-wrappers.js";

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
   * and so does the script of a shell that does not read a line the way bash does (`fish`, `pwsh`;
   * see {@link scriptStandsForLine}), so it must be allowed by name (fail closed).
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
  collect(tokensOf(line, { all, leaves }), 0, { all, leaves });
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
  collect(lexed.tokens, 0, { all, leaves: [] });
  const commands = all.filter((command) => !PREFIXED.has(command));
  if (lexed.anomalies.length === 0) return commands;
  return commands.map(({ words }) => ({ words, exact: words.map(() => false) }));
}

/** One redirect of a simple command: its operator and its target as written (expansions shown as `$NAME`, `$(…)`). */
export interface ShellLineRedirect {
  readonly op: string;
  readonly target: string;
}

/** What the rules read of a line besides its commands. Internal: the command approval reads it. */
export interface ShellLineReading {
  /**
   * Every redirect the line's simple commands make, at every depth the segments are read at: in `$(…)`, behind a
   * wrapper, and in the literal script of `bash -c '…'`.
   */
  readonly redirects: ShellLineRedirect[];
  /** Part of the line nests deeper than the segments are read, so commands in it are in neither list. */
  tooDeep: boolean;
  /**
   * The words of every simple command, at the same depths, after quote removal and with expansions as written: a quoted
   * `a;` or `a)` stays one word of its command, and a substitution's `)` never ends the command that holds it.
   */
  readonly commands: (readonly string[])[];
}

/** Read a line's redirects and depth (see {@link ShellLineReading}). Internal. */
export function readShellLineAtAnyDepth(line: string): ShellLineReading {
  const reading: ShellLineReading = { redirects: [], tooDeep: false, commands: [] };
  const into: Into = { leaves: [], reading };
  collect(tokensOf(line, into), 0, into);
  return reading;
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

/** Where one reading puts what it finds: the commands for the rules (`all`), the allow list's `leaves`, and the {@link ShellLineReading}. */
interface Into {
  readonly all?: OmegaShellCommandWords[];
  readonly leaves: OmegaShellCommandWords[];
  readonly reading?: ShellLineReading;
}

/** The tokens of `text`; a part nested too deeply for the lexer is not among them, which {@link tooDeep} records. */
function tokensOf(text: string, into: Into): readonly ShellToken[] {
  spendShellReading(text.length);
  const lexed = lexShellLine(text);
  if (lexed.anomalies.includes("nesting too deep")) tooDeep(into);
  return lexed.tokens;
}

/** Commands nested deeper than the rules are read: no allow rule covers them, and the approval asks about the line. */
function tooDeep(into: Into): void {
  into.leaves.push({ words: ["$(…)"], exact: [false] });
  if (into.reading !== undefined) into.reading.tooDeep = true;
}

function collect(tokens: readonly ShellToken[], depth: number, into: Into): void {
  if (depth > MAX_DEPTH) {
    tooDeep(into);
    return;
  }
  for (const event of parseShellEvents(tokens)) {
    if (event.kind === "arith") {
      for (const body of event.nested) collect(body, depth + 1, into);
      continue;
    }
    if (event.kind !== "command") {
      collectSubstitutions(event.words ?? [], depth, into);
      continue;
    }
    // A substitution runs wherever it is written: in an assignment, a redirect target or an unquoted here-document body too.
    collectSubstitutions(event.assignments, depth, into);
    for (const redirect of event.redirects) {
      if (redirect.target !== undefined) {
        into.reading?.redirects.push({ op: redirect.op, target: renderWord(redirect.target) });
        collectSubstitutions([redirect.target], depth, into);
      }
      if (redirect.heredoc !== undefined) collectSubstitutions([{ kind: "word", parts: redirect.heredoc }], depth, into);
    }
    if (event.words.length === 0) {
      into.all?.push({ words: [], exact: [] });
      continue;
    }
    collectSubstitutions(event.words, depth, into);
    const command = { words: event.words.map(renderWord), exact: event.words.map(isExactWord) };
    into.reading?.commands.push(command.words);
    into.all?.push(command);
    // `NAME=value cmd` runs cmd with an environment the bare command does not show (`GIT_SSH_COMMAND=…`,
    // `PATH=./bin:$PATH`): list the prefixed command too, so a deny still matches the bare command and an
    // allow must name the prefixed one.
    const prefixed =
      event.assignments.length > 0
        ? { words: [...event.assignments.map(renderWord), ...command.words], exact: [...event.assignments.map(() => false), ...command.exact] }
        : undefined;
    if (prefixed !== undefined) {
      PREFIXED.add(prefixed);
      into.all?.push(prefixed);
    }
    if (!collectInvocation(command, event.words.map(literalText), depth, into) || prefixed !== undefined) into.leaves.push(prefixed ?? command);
  }
}

/**
 * Whether an allow list covers a `-c` line of `shell` by the commands of its script: only when the commands read here
 * are the ones that shell runs. `zsh` counts too: it is a login shell people's lines run in, and rules name its commands.
 */
function scriptStandsForLine(shell: string): boolean {
  return readsLinesLikeBash(shell) || shell === "zsh";
}

/**
 * Follow a shell or a chain of wrappers from the command's program. Returns true when the shell's literal script
 * replaced the segment for the allow list ({@link scriptStandsForLine}). A chain is followed in one pass
 * (`env env … true` reads each word once); only the texts it hands the rules cost more, and each is spent from the
 * judgement's reading budget.
 */
function collectInvocation(command: OmegaShellCommandWords, literals: readonly (string | undefined)[], depth: number, into: Into): boolean {
  const splits: (readonly [string, OmegaShellCommandWords[]])[] = [];
  let start = 0;
  let replaced = false;
  for (;;) {
    const program = baseName(literals[start]);
    if (program === undefined) break;
    if (isShellProgram(program)) {
      const scan = scanShellInvocation(literals, start + 1);
      const script = scan.inlineCommand ?? (scan.command !== undefined ? literals[scan.command] : undefined);
      if (script !== undefined) {
        replaced = start === 0 && scriptStandsForLine(program);
        const inner = replaced ? into : { ...into, leaves: [] };
        collect(tokensOf(script, inner), depth + 1, inner);
      }
      break;
    }
    const wrapper = COMMAND_WRAPPERS[program];
    if (wrapper === undefined) break;
    const scan = scanWrapper(wrapper, literals, start + 1);
    if (scan.split !== undefined) splits.push([scan.split, start === 0 ? into.leaves : []]);
    if (scan.program <= start) break;
    if (into.all !== undefined) {
      const words = command.words.slice(scan.program);
      spendShellReading(words.length + words.reduce((sum, word) => sum + word.length, 0));
      into.all.push({ words, exact: command.exact.slice(scan.program) });
    }
    start = scan.program;
  }
  // Each wrapper's `-S` string, innermost first, as the wrappers were read before.
  for (const [split, leaves] of splits.reverse()) collect(tokensOf(split, { ...into, leaves }), depth + 1, { ...into, leaves: [] });
  return replaced;
}

function collectSubstitutions(words: readonly ShellWord[], depth: number, into: Into): void {
  for (const word of words) {
    for (const part of word.parts) {
      if (part.kind === "command-sub" || part.kind === "process-sub") collect(part.body, depth + 1, into);
      else if (part.kind === "complex-param" || part.kind === "arith") for (const body of part.nested) collect(body, depth + 1, into);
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

/**
 * The reading one judgement of a line may do. Each reader of the line is linear in the text it reads, but a line can
 * hand the rules far more text than it holds (`env env … true` gives a command per wrapper, each nearly the whole line),
 * so every text a judgement lexes or matches is charged, in characters, to ONE allowance the judgement opens; past it
 * {@link ShellReadingTooLarge} ends the reading and the judgement asks (fail closed). Internal.
 */
export class ShellReadBudget {
  /**
   * Characters a judgement may read: a floor for short lines, then this many per character of the line (a plain line
   * reads about a dozen times its length), and never more than the ceiling, so no line holds the event loop for long.
   */
  static readonly PER_CHARACTER = 32;
  static readonly FLOOR = 1_048_576;
  static readonly CEILING = 8_388_608;
  private spentCharacters = 0;
  readonly limit: number;

  /** `characters`: the length of what the judgement was given to read (the line, and its standard input). */
  constructor(characters: number) {
    this.limit = Math.min(ShellReadBudget.CEILING, ShellReadBudget.FLOOR + ShellReadBudget.PER_CHARACTER * characters);
  }

  get spent(): number {
    return this.spentCharacters;
  }

  spend(characters: number): void {
    this.spentCharacters += characters;
    if (this.spentCharacters > this.limit) throw new ShellReadingTooLarge();
  }

  /** Spend the rest: what this judgement reads next is past the budget (a reader upstream already gave up). */
  exhaust(): void {
    this.spentCharacters = Math.max(this.spentCharacters, this.limit + 1);
  }
}

/** The risk factor of a line a judgement stopped reading at its {@link ShellReadBudget}: it is asked about. Internal. */
export const TOO_LARGE_TO_GRADE = "too_large_to_grade";

/** Thrown when a judgement's {@link ShellReadBudget} runs out. Internal. */
export class ShellReadingTooLarge extends Error {
  constructor() {
    super("the command is too large or too deeply chained to read within its budget");
    this.name = "ShellReadingTooLarge";
  }
}

/** The budget of the judgement running now: readers are synchronous, so one judgement runs at a time. */
let activeBudget: ShellReadBudget | undefined;

/**
 * Run one judgement within `budget`, or within the budget of the judgement that encloses it (a judgement made while
 * grading a line spends from that line's allowance). Internal.
 */
export function withinShellReadBudget<T>(budget: ShellReadBudget, judge: () => T): T {
  if (activeBudget !== undefined) return judge();
  activeBudget = budget;
  try {
    return judge();
  } finally {
    activeBudget = undefined;
  }
}

/** Charge `characters` of reading to the judgement running now; nothing outside one. Internal. */
export function spendShellReading(characters: number): void {
  activeBudget?.spend(characters);
}
