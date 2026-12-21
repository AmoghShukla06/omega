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
import { COMMAND_WRAPPERS, isShellProgram, scanShellInvocation, scanWrapper } from "./shell-line-wrappers.js";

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
  collect(tokensOf(line, leaves), 0, all, leaves);
  return { all: unique(all), leaves: unique(leaves) };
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
  const leaves: string[] = [];
  collect(tokensOf(line, leaves, reading), 0, [], leaves, reading);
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

/** The tokens of `text`; a part nested too deeply for the lexer is not among them, which {@link tooDeep} records. */
function tokensOf(text: string, leaves: string[], reading?: ShellLineReading): readonly ShellToken[] {
  const lexed = lexShellLine(text);
  if (lexed.anomalies.includes("nesting too deep")) tooDeep(leaves, reading);
  return lexed.tokens;
}

/** Commands nested deeper than the rules are read: no allow rule covers them, and the approval asks about the line. */
function tooDeep(leaves: string[], reading?: ShellLineReading): void {
  leaves.push("$(…)");
  if (reading !== undefined) reading.tooDeep = true;
}

function collect(tokens: readonly ShellToken[], depth: number, all: string[], leaves: string[], reading?: ShellLineReading): void {
  if (depth > MAX_DEPTH) {
    tooDeep(leaves, reading);
    return;
  }
  for (const event of parseShellEvents(tokens)) {
    if (event.kind === "arith") {
      for (const body of event.nested) collect(body, depth + 1, all, leaves, reading);
      continue;
    }
    if (event.kind !== "command") {
      collectSubstitutions(event.words ?? [], depth, all, leaves, reading);
      continue;
    }
    // A substitution runs wherever it is written: in an assignment, a redirect target or an unquoted here-document body too.
    collectSubstitutions(event.assignments, depth, all, leaves, reading);
    for (const redirect of event.redirects) {
      if (redirect.target !== undefined) {
        reading?.redirects.push({ op: redirect.op, target: renderWord(redirect.target) });
        collectSubstitutions([redirect.target], depth, all, leaves, reading);
      }
      if (redirect.heredoc !== undefined) collectSubstitutions([{ kind: "word", parts: redirect.heredoc }], depth, all, leaves, reading);
    }
    if (event.words.length === 0) continue;
    collectSubstitutions(event.words, depth, all, leaves, reading);
    const texts = event.words.map(renderWord);
    reading?.commands.push(texts);
    const literals = event.words.map(literalText);
    const segment = texts.join(" ");
    all.push(segment);
    if (!collectInvocation(texts, literals, 0, depth, all, leaves, reading)) leaves.push(segment);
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
  reading?: ShellLineReading
): boolean {
  const program = baseName(literals[start]);
  if (program === undefined) return false;
  if (isShellProgram(program)) {
    const scan = scanShellInvocation(literals, start + 1);
    const script = scan.inlineCommand ?? (scan.command !== undefined ? literals[scan.command] : undefined);
    if (script === undefined) return false;
    collect(tokensOf(script, leaves, reading), depth + 1, all, leaves, reading);
    return true;
  }
  const wrapper = COMMAND_WRAPPERS[program];
  if (wrapper !== undefined) {
    const scan = scanWrapper(wrapper, literals, start + 1);
    if (scan.program > start) {
      all.push(texts.slice(scan.program).join(" "));
      collectInvocation(texts, literals, scan.program, depth, all, [], reading);
    }
    if (scan.split !== undefined) collect(tokensOf(scan.split, leaves, reading), depth + 1, all, [], reading);
  }
  return false;
}

function collectSubstitutions(words: readonly ShellWord[], depth: number, all: string[], leaves: string[], reading?: ShellLineReading): void {
  for (const word of words) {
    for (const part of word.parts) {
      if (part.kind === "command-sub" || part.kind === "process-sub") collect(part.body, depth + 1, all, leaves, reading);
      else if (part.kind === "complex-param" || part.kind === "arith") for (const body of part.nested) collect(body, depth + 1, all, leaves, reading);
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
