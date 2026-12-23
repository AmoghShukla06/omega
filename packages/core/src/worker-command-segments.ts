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
  if (lexed.anomalies.length === 0) return all;
  return all.map(({ words }) => ({ words, exact: words.map(() => false) }));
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
 * wrapper), and whether some part of the line was not read with certainty: the lexer could not, or it nests too deeply.
 */
export function omegaShellCommandWordDetails(line: string): {
  readonly commands: readonly OmegaShellCommandWordDetails[];
  readonly anomalies: boolean;
} {
  const details: OmegaShellCommandWordDetails[] = [];
  const reading: ShellLineReading = { redirects: [], tooDeep: false, commands: [] };
  const into: Into = { leaves: [], reading, details };
  spendShellReading(line.length);
  const lexed = lexShellLine(line);
  collect(lexed.tokens, 0, into);
  return { commands: details, anomalies: lexed.anomalies.length > 0 || reading.tooDeep };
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
  /** Each command's words after brace expansion ({@link omegaShellCommandWordDetails}). */
  readonly details?: OmegaShellCommandWordDetails[];
  /** Each simple command with where its wrappers' commands start ({@link shellCommandChains}). */
  readonly chains?: ShellCommandChain[];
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
    if (event.kind === "for") {
      // Each word of the list is a value of the loop's variable.
      const values = into.details === undefined ? [] : commandWords(event.words ?? []).texts;
      if (values.length > 0) into.details?.push({ texts: [], literals: [], splits: [], assignments: values.map((value) => `${event.name}=${value}`) });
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
      // An assignment's value is text a later word may run (`c='omega deploy'; $c`).
      if (event.assignments.length > 0) into.details?.push(commandWords([], event.assignments));
      into.all?.push({ words: [], exact: [] });
      continue;
    }
    collectSubstitutions(event.words, depth, into);
    const command = { words: event.words.map(renderWord), exact: event.words.map(isExactWord) };
    into.reading?.commands.push(command.words);
    into.all?.push(command);
    into.chains?.push({ words: command.words, starts: [0] });
    into.details?.push(commandWords(event.words, event.assignments));
    if (!collectInvocation(event.words, command, depth, into)) into.leaves.push(command);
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
function collectInvocation(shellWords: readonly ShellWord[], command: OmegaShellCommandWords, depth: number, into: Into): boolean {
  const literals = shellWords.map(literalText);
  const splits: (readonly [string, OmegaShellCommandWords[]])[] = [];
  const followed = new Set<string>();
  const chain = into.chains?.at(-1);
  // The characters of the words from `start` on, one more for each word: what a text of them costs to read.
  let left = command.words.reduce((sum, word) => sum + word.length + 1, 0);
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
    followed.add(program);
    const scan = scanWrapper(wrapper, literals, start + 1);
    if (scan.split !== undefined) splits.push([scan.split, start === 0 ? into.leaves : []]);
    if (scan.program <= start) break;
    for (let word = start; word < scan.program && word < command.words.length; word += 1) left -= command.words[word]!.length + 1;
    if (into.all !== undefined || chain !== undefined) spendShellReading(left);
    chain?.starts.push(scan.program);
    into.all?.push({ words: command.words.slice(scan.program), exact: command.exact.slice(scan.program) });
    // For the words after expansion, the longer command read before holds every word of this one, so a wrapper repeated
    // in the chain adds nothing.
    if (into.details !== undefined && !followed.has(baseName(literals[scan.program]) ?? "")) {
      spendShellReading(left);
      into.details.push(commandWords(shellWords.slice(scan.program)));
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
  let lastClose = -1;
  for (const [index, atom] of atoms.entries()) if (atom.kind === "char" && atom.char === "]") lastClose = index;
  return atoms.some((atom, index) => atom.kind === "char" && atom.special
    && (atom.char === "*" || atom.char === "?" || (atom.char === "[" && index < lastClose)));
}

/** Bash brace expansion of one word into `out`; false when a sequence (`{a..z}`) or the size cap stops it. */
function expandBraces(atoms: readonly Atom[], out: Atom[][]): boolean {
  if (out.length > MAX_BRACE_WORDS) return false;
  spendShellReading(atoms.length); // each alternative reads the whole word again
  const is = (index: number, char: string): boolean => {
    const atom = atoms[index];
    return atom?.kind === "char" && atom.special && atom.char === char;
  };
  let lastClose = atoms.length - 1;
  while (lastClose >= 0 && !is(lastClose, "}")) lastClose -= 1;
  for (let open = 0; open < lastClose; open += 1) {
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
    if (close < 0) {
      spendShellReading(atoms.length - open);
      continue;
    }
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

/**
 * {@link withinShellReadBudget} for a check that can also be made on its own: outside any judgement, a line past
 * `budget` gives `tooLarge()`; inside one the error goes on to the judgement, which asks about the whole line. Internal.
 */
export function withinOwnShellReadBudget<T>(budget: ShellReadBudget, check: () => T, tooLarge: () => T): T {
  if (activeBudget !== undefined) return check();
  try {
    return withinShellReadBudget(budget, check);
  } catch (error) {
    if (!(error instanceof ShellReadingTooLarge)) throw error;
    return tooLarge();
  }
}

/** Charge `characters` of reading to the judgement running now; nothing outside one. Internal. */
export function spendShellReading(characters: number): void {
  activeBudget?.spend(characters);
}
/** One simple command's words, and where in them it and each command its wrappers start begins: `env nice ls` is 0, 1, 2. Internal. */
export interface ShellCommandChain {
  readonly words: readonly string[];
  readonly starts: number[];
}
/**
 * The texts of {@link OmegaShellCommandSegments.all}, each chain of wrappers held once instead of one text per wrapper,
 * for a reader that can weigh a chain in one pass. It spends what {@link splitOmegaShellCommandSegments} spends. Internal.
 */
export function shellCommandChains(line: string): readonly ShellCommandChain[] {
  const into: Into = { leaves: [], chains: [] };
  collect(tokensOf(line, into), 0, into);
  return into.chains!;
}
