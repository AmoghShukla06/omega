/**
 * @module shell-line-guard
 *
 * THE ONE CHECK EVERY BASH-STARTED COMMAND LINE PASSES BEFORE IT IS SPAWNED.
 *
 * `terminal_exec` with a whole command line, the `shell` tool and the operator's `!` quick shell all
 * spawn `bash -lc <line>`. The sandbox's denylist and protected-path scan used to look only at that
 * argv: the program was `bash`, so `echo x && rm f`, `rm *.log` and `true | sudo ls` ran denied
 * programs with no refusal, and the path scan read raw characters, so `cat .en?`, `cat '.e''nv'`,
 * `cat $PWD/.env` and `cd sub && cat ../.env` printed a protected file. `LocalSandbox.run` now calls
 * {@link guardShellCommand} with the exact argv, working directory and environment it is about to
 * spawn with, and refuses what this returns as denied or protected — for every caller at once.
 *
 * For every simple command in the line (after `&&` `||` `;` `|` `&`, newlines, in subshells, groups,
 * loop bodies and `$(…)` bodies) the program word — after quote removal, and through wrappers such
 * as `env`, `command`, `exec`, `nohup`, `nice`, `time`, `timeout`, `sudo`, `xargs` and `find
 * -exec/-delete` — is checked against the sandbox denylist; every word and redirect target is
 * checked against the protected paths after brace, tilde and parameter expansion, with globs
 * expanded the way bash would and relative paths resolved through static `cd`s in the line.
 *
 * What cannot be decided before bash runs — command/process substitution, `eval`, `source`, nested
 * `bash -c`, a shell reading commands from its input, arithmetic with side effects, variables neither
 * in the environment nor assigned a literal by the line, a program name built at run time — is
 * returned in `unresolved`. The sandbox cannot ask anyone, so it runs such a line; approval gates
 * MUST ask before it does (fail closed).
 *
 * A direct argv (no shell) keeps the sandbox's historical path scan unchanged; only its program is
 * looked through wrappers here (`env rm f`, `find . -delete`).
 *
 * Layers: `shell-line-lexer` (words, quote removal) → `shell-line-commands` (which word is a
 * program) → `shell-line-expand` / `shell-line-params` (brace/tilde/parameter expansion, splitting) →
 * `shell-line-programs` (denylist through wrappers) and `shell-line-paths` (protected paths, globs,
 * `cd`). `shell-line-variables` says which variables the line changes and whether they can be
 * followed. This module walks the line in order and owns what the line itself changes: variable
 * values (a literal `x=5` is bound from there on), loop values, functions.
 */
import path from "node:path";
import { stat } from "node:fs/promises";
import { ownCopy, ownField, regExpTest } from "./own-fields.js";
import { checkReadingOnce, type PathReads } from "./path-lookups.js";
import { parseShellEvents, type ShellEvent } from "./shell-line-commands.js";
import { charactersIn, expandShellWord, arithmeticHasSideEffects, type ShellExpansionScope, type ShellParamValue } from "./shell-line-expand.js";
import { lexShellLine, plainText, type ShellRedirect, type ShellToken, type ShellWord } from "./shell-line-lexer.js";
import { exclusionOperands, literalShellField, readsGitObjects, shellFieldInfo, ShellPathTracker, WORD_BREAK, type ShellFieldInfo } from "./shell-line-paths.js";
import { insteadOfReading, mentionedWords, mentionOfInput, messageWords, patternUse, showsItsInput, type PatternUse, type ShellMention } from "./shell-line-mentions.js";
import { checkLauncherAssignment, checkShellPrograms, CODE_VARIABLES, LAUNCHER_VARIABLE_ASSIGNMENT, UNFOLLOWED_PROGRAMS, type ShellProgramHost } from "./shell-line-programs.js";
import { gitTargetIsProtected, type PathKind } from "./shell-line-git-writes.js";
import { CODE_VARIABLE_MENTION, DIGIT_VARIABLES, QUOTED_SUBSTITUTION, assignmentTargets, collectFunctionNames, collectShellVariableFacts, variablesRead, type ShellVariableFacts } from "./shell-line-variables.js";
import { isShellProgram, readsLinesLikeBash, scanShellInvocation, shellProgramName } from "./shell-line-wrappers.js";
import { zshCommandLineDivergence, zshProgramCandidates } from "./shell-line-zsh.js";
import type { SandboxCommandUnresolved } from "./types.js";

export type ShellLineUnresolved = SandboxCommandUnresolved;
export type ShellLineUnresolvedFactor = SandboxCommandUnresolved["factor"];

export interface ShellLineGuardPolicy {
  readonly root: string;
  /** Absolute working directory the command starts in. */
  readonly cwd: string;
  /** The exact environment the spawned process receives. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The sandbox's own denylist matcher. */
  readonly deniedProgram: (program: string) => boolean;
  /**
   * A denied program the policy ASKS about instead of refusing (a delete program under kernel shell
   * confinement — `confinedDeletePrograms`). The walk reports it as `confined_file_delete` in
   * `unresolved` rather than as `denied`, so the line runs only after a gate has asked. Omitted ⇒
   * every denied program is refused, as before.
   */
  readonly askProgram?: (program: string) => boolean;
  /** The denylist rules, for a program word that is itself a glob (`/bin/r?`). */
  readonly denylist: readonly string[];
  /** The sandbox's own protected-path matcher; omitted when the sandbox protects no paths. */
  readonly protectedPathOf?: (absolutePath: string) => Promise<string | undefined>;
  /** Existing protected paths (lexical and real), for glob patterns: `{ path, matched }`. */
  readonly protectedTargets?: readonly { readonly path: string; readonly matched: string }[];
  /** Names protected in every folder, for a quoted pattern that a program expands. */
  readonly protectedNames?: readonly string[];
  /**
   * What `protectedPathOf` answers for a path protected by its place. A word that is only printed, listed or searched for counts
   * for these, not for a name protected in every folder. Omitted: it counts for whatever `protectedPathOf` answers.
   */
  readonly protectedPaths?: readonly string[];
  /** The command's cancellation: a cancelled command stops the glob walk early (it is never spawned). */
  readonly signal?: AbortSignal;
  /** Where a directory a glob walks, or a path read through `..`, is on the host (a Docker run's workspace, seen as the container sees it). */
  readonly directoryOnHost?: (directory: string) => Promise<string | undefined>;
  /**
   * The root's `.git` (absolute), when it is a protected path: a `git` subcommand that writes it is
   * denied before it runs, unless the command is aimed at another repository.
   */
  readonly protectedGitDirectory?: string;
  /**
   * Called with the words of every program the line starts, from the program word on (a word built at
   * run time is `undefined`): each simple command of a `sh -c` line, and the program behind a wrapper
   * such as `env` or `xargs`. The sandbox grades each against its `commandApproval` rules.
   */
  readonly onProgram?: (words: readonly (string | undefined)[], wrapped: boolean) => void;
  /**
   * Called with the detail of every `unresolvable_shell_construct` the walk meets, before the cap on
   * `unresolved`: a sandbox that must know whether there was any (an allowlist) cannot rely on that capped list.
   */
  readonly onUnresolvableConstruct?: (detail: string) => void;
  /** Optional standard input payload passed to the spawned process (`command.stdin`). */
  readonly stdin?: string;
}

export interface ShellLineVerdict {
  readonly denied?: { readonly program: string; readonly via?: string };
  readonly protectedPath?: { readonly matched: string; readonly inWord?: boolean };
  /** For a protected path: what a person can do instead, where that is known. */
  readonly instead?: string;
  readonly unresolved: readonly ShellLineUnresolved[];
  /** The argv, with a blank for every word that is only printed, listed or searched for. */
  readonly unmentioned: readonly string[];
  /** True when the argv is a shell running a command line (`bash -lc <line>`). */
  readonly shellLine: boolean;
  /** The line was not read to its end: why, as a refusal for a caller nobody can answer. */
  readonly unfinished?: string | undefined;
}

/** The `[[ ]]` operators whose operands bash evaluates as arithmetic or as a variable reference. */
const COND_EVALUATING_OPERATOR = /^-(?:eq|ne|lt|le|gt|ge|v|R)$/;

interface Frame {
  /** `$0`, `$1`, … — undefined when the line can change them (`shift`, `set`). */
  readonly positional: readonly string[] | undefined;
}

/** Shells that read a `-c` line the way the bash lexer here reads it. zsh is checked by `shell-line-zsh`. */
export const BASH_READ_SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "dash", "ash", "posh"]);

/** Whether `shell` reads a `-c` line the way the bash lexer here reads it. zsh is checked by `shell-line-zsh`. */
const readsLikeTheLexer = (shell: string): boolean => shell === "posh" || readsLinesLikeBash(shell);

const MAX_DEPTH = 8;
const MAX_UNRESOLVED = 8;
/** Loop and variable values checked one by one (`for f in src/*.ts`); past this they stay unknown. */
const MAX_LOOP_BINDINGS = 2048;
/**
 * What reading all the words of one line may cost, its variables filled in, its loops followed and the lines nested in it
 * read: about a second. One is a character of a value.
 */
const MAX_READING_COST = 6_000_000;
/** Reading a word again that stays the same around a loop. */
const KNOWN_WORD_COST = 4;

interface ZshOnlyConstruct {
  readonly body?: string;
  readonly detail: string;
}

/**
 * Find zsh-only command-bearing forms that the bash lexer cannot represent. `e:` glob
 * qualifiers and `=(...)` process substitutions can execute a command without spelling
 * `$(` or a simple command word in the source line. The caller supplies only a zsh line.
 */
function zshOnlyConstructs(text: string): readonly ZshOnlyConstruct[] {
  const found: ZshOnlyConstruct[] = [];
  for (let i = 0; i < text.length; i += 1) {
    // `=(…)` only at the start of a word: `x=(rm a)` is an array assignment, not a process substitution.
    const processStart = text[i] === "=" && text[i + 1] === "(" && (i === 0 || /[\s;&|<>(]/.test(text[i - 1]!));
    const qualifierStart = text[i] === "(" && (text.startsWith("e:", i + 1) || text[i + 1] === "+");
    if (!processStart && !qualifierStart) continue;
    const open = processStart ? i + 1 : i;
    let depth = 0;
    let quote: "'" | '"' | undefined;
    let escaped = false;
    let close = -1;
    for (let j = open; j < text.length; j += 1) {
      const ch = text[j]!;
      if (escaped) { escaped = false; continue; }
      if (ch === "\\" && quote !== "'") { escaped = true; continue; }
      if (quote !== undefined) {
        if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) { close = j; break; }
      }
    }
    if (close < 0) {
      found.push({ detail: processStart ? "zsh process substitution" : "zsh glob qualifier" });
      continue;
    }
    const content = text.slice(open + 1, close).trim();
    if (processStart) {
      found.push({ ...(content.length > 0 ? { body: content } : {}), detail: "zsh process substitution" });
    } else if (content.startsWith("e:")) {
      let body = content.slice(2).trim();
      if (body.endsWith(":")) body = body.slice(0, -1).trim();
      if (body.length >= 2 && ((body.startsWith("'") && body.endsWith("'")) || (body.startsWith('"') && body.endsWith('"')))) {
        body = body.slice(1, -1);
      }
      found.push({ ...(body.length > 0 ? { body } : {}), detail: "zsh glob qualifier" });
    } else {
      found.push({ detail: "zsh glob qualifier" });
    }
    i = close;
  }
  return found;
}

/** Guard one argv the sandbox is about to spawn. Never throws for any input. */
export async function guardShellCommand(argv: readonly string[], policy: ShellLineGuardPolicy): Promise<ShellLineVerdict> {
  return guardShellCommandReading(argv, policy, () => ({}));
}

/**
 * {@link guardShellCommand} for a sandbox whose own path questions, `pathsOf`, read through the check's {@link PathReads}: they
 * are made anew if the line is checked again ({@link checkReadingOnce}), and `policy` hears only of the check that counts.
 */
export async function guardShellCommandReading(
  argv: readonly string[],
  policy: ShellLineGuardPolicy,
  pathsOf: (reads: PathReads) => Pick<ShellLineGuardPolicy, "protectedPathOf" | "directoryOnHost">
): Promise<ShellLineVerdict> {
  const { verdict, told } = await checkReadingOnce(async (reads) => {
    const told: (() => void)[] = [];
    const heard = ownCopy<ShellLineGuardPolicy>({
      ...policy,
      ...pathsOf(reads),
      onProgram: (words, wrapped) => told.push(() => policy.onProgram?.(words, wrapped)),
      onUnresolvableConstruct: (detail) => told.push(() => policy.onUnresolvableConstruct?.(detail))
    });
    return { verdict: await walkShellCommand(argv, heard, reads), told };
  }, ({ verdict }) => verdict.denied !== undefined || verdict.protectedPath !== undefined);
  for (const tell of told) tell();
  return verdict;
}

async function walkShellCommand(argv: readonly string[], policy: ShellLineGuardPolicy, reads: PathReads): Promise<ShellLineVerdict> {
  const walk = new ShellLineWalk(policy, argv.join(" "), reads);
  try {
    return await walkWhole(walk, argv, policy);
  } catch (error) {
    if (!(error instanceof ReadingStopped) && !(error instanceof RangeError)) throw error;
    return walk.unfinished(argv, error instanceof ReadingStopped ? TOO_LONG_TO_CHECK : NESTED_TOO_DEEPLY);
  }
}
async function walkWhole(walk: ShellLineWalk, argv: readonly string[], policy: ShellLineGuardPolicy): Promise<ShellLineVerdict> {
  await walk.start();
  const processStdin = ownField(policy, "stdin");
  const program = argv[0];
  const shell = program === undefined ? undefined : shellProgramName(program);
  if (shell !== undefined && isShellProgram(shell)) {
    // zsh runs code this bash-shaped walk cannot see. Only a line in the subset both shells read the same
    // way is vouched for; any other zsh line is unresolved, so a gate asks before it runs.
    const zshDivergence = shell === "zsh" ? zshCommandLineDivergence(argv) : undefined;
    if (zshDivergence !== undefined) walk.unresolve("unresolvable_shell_construct", `zsh may run this line differently from how it was checked: ${zshDivergence}`);
    const scan = scanShellInvocation(argv, 1);
    if (scan.command !== undefined) {
      const text = argv[scan.command]!;
      if (shell !== "zsh" && !readsLikeTheLexer(shell)) walk.unresolve("unresolvable_shell_construct", `${shell} does not read command lines the way bash does`);
      await walk.line(text, argv.slice(scan.command + 1));
      const unmentioned = zshDivergence === undefined ? argv.map((word, index) => (index === scan.command ? walk.unmentionedText(text) : word)) : argv;
      if (shell === "zsh") {
        await walk.zshOnlyConstructs(text);
        if (zshDivergence !== undefined) walk.zshDeniedNames(text);
      }
      return walk.verdict(true, unmentioned);
    }
  }
  const mentions = await walk.argvCommand(argv.map(literalShellField), processStdin);
  return walk.verdict(false, argv.map((word, index) => (mentions.has(index) ? "" : word)));
}

class ShellLineWalk implements ShellProgramHost {
  private denied: ShellLineVerdict["denied"];
  private readonly unresolved = new Map<string, ShellLineUnresolved>();
  private readonly paths: ShellPathTracker;
  private depth = 0;
  private readingCost = 0;
  private readonly literalFields = new WeakMap<ShellWord, readonly ShellFieldInfo[]>();
  /** > 0 while walking a `$(…)`/`<(…)`/`${…}` body: a subshell, whose assignments never replace. */
  private subDepth = 0;
  /** The command being checked is git itself, at the top of the line. */
  private gitIsCommand = false;
  private readonly facts: ShellVariableFacts = { unknown: new Set(), all: false };
  /**
   * The values a variable may hold at this point of the walk — `for NAME in …` values, and literal
   * assignments (`x=5`) — or undefined when not statically known; and the value bound right now.
   */
  private readonly values = new Map<string, readonly string[] | undefined>();
  private readonly binding = new Map<string, string>();
  /** The words of the line itself, and which of them are only {@link ShellMention}s. */
  private spans: ReadonlyMap<ShellWord, readonly [number, number]> | undefined;
  private readonly mentioned: (readonly [number, number])[] = [];
  /** Whether the line, or one around it, pipes text to a program that may open the files it names; and to one, or a file, that keeps it. */
  private piped = false;
  private kept = false;
  private instead: string | undefined;
  /** How often something the walk cannot see was reported. */
  private reports = 0;
  /** The files the line writes; undefined for one that is not known. */
  private readonly written: (string | undefined)[] = [];
  /** Whether a command name may run something else: after `alias`, `hash` or `enable`. */
  private renamed = false;
  private functions: ReadonlySet<string> = new Set();
  private functionsFor: string | undefined;
  private openFileFor: string | undefined;
  private openFile = false;
  /** The answers of {@link namedAgain}, for the text they were given for. */
  private readonly again = new Map<string, boolean>();
  private againFor: string | undefined;

  readonly denylist: readonly string[];
  readonly gitTargetsProtectedRepository: ShellProgramHost["gitTargetsProtectedRepository"];

  constructor(private readonly policy: ShellLineGuardPolicy, private rawAll: string, reads: PathReads) {
    this.denylist = policy.denylist;
    const protectedGit = policy.protectedGitDirectory;
    const kindOf = reads.lookup(async (candidate): Promise<PathKind> => {
      const info = await stat(candidate);
      return info.isDirectory() ? "directory" : info.isFile() ? "file" : "other";
    });
    this.gitTargetsProtectedRepository = protectedGit === undefined ? undefined : async (target) => {
      // GIT_DIR / GIT_COMMON_DIR in the command's environment or anywhere in the line point git elsewhere.
      if (policy.env["GIT_DIR"] !== undefined || policy.env["GIT_COMMON_DIR"] !== undefined || /\bGIT_(?:COMMON_)?DIR\b/.test(this.rawAll)) return false;
      const bases = this.paths.possibleCwds(this.gitIsCommand);
      if (bases === undefined) this.unresolve("unresolvable_path_shape", "a git write after a cd the guard cannot follow");
      return bases !== undefined && gitTargetIsProtected(bases, target, protectedGit, reads.realPath, kindOf);
    };
    this.paths = new ShellPathTracker(policy, (factor, detail, file) => this.unresolve(factor, detail, file), reads);
  }

  async start(): Promise<void> {
    await this.paths.addCwd(this.policy.cwd);
  }

  program(words: readonly (string | undefined)[], wrapped: boolean): void {
    this.policy.onProgram?.(words, wrapped);
  }

  /**
   * A direct argv (no shell): its words reach the program as given. The sandbox's own path scan
   * (unchanged: it skips words holding `*` `?` `$`) judges its paths; the program is looked through
   * wrappers here, so `env rm f` and `find . -delete` are the `rm` they run.
   */
  async argvCommand(fields: readonly ShellFieldInfo[], stdin?: string): Promise<ReadonlyMap<number, ShellMention>> {
    // That scan resolves from the starting directory only; a program that moves first (`tar -C DIR`) is checked here.
    const git = readsGitObjects(fields.map((field) => field.literal)); // `git show REV:FILE` reads from the top of the repository
    const moved = await this.paths.enterCommand(fields);
    const words = fields.map((field) => field.literal);
    const mentions = mentionedWords(words, { shown: true, listed: true });
    this.instead = insteadOfReading(words);
    const patterns = patternUse(words);
    for (const [index, field] of fields.entries()) {
      const mention = mentions.get(index);
      if (moved || (mention !== undefined && mention !== "text") || (git && field.literal?.includes(":") === true)) await this.checkPath(field, { git, mention, patterns: patterns(index) });
    }
    this.paths.leaveCommand();
    await checkShellPrograms(this, fields, 0, stdin);
    return mentions;
  }

  verdict(shellLine: boolean, unmentioned: readonly string[]): ShellLineVerdict {
    return {
      ...(this.denied !== undefined ? { denied: this.denied } : {}),
      ...(this.paths.hit !== undefined ? { protectedPath: this.paths.hit } : {}),
      ...(this.instead !== undefined ? { instead: this.instead } : {}),
      // Code the guard cannot see outranks a path it cannot see: the first entry is the one a gate shows.
      unresolved: [...this.unresolved.values()].sort((a, b) => Number(a.factor !== "unresolvable_shell_construct") - Number(b.factor !== "unresolvable_shell_construct")),
      unmentioned,
      shellLine
    };
  }

  /** The verdict of a line the walk left before its end: what it found until then counts, and nothing vouches for the rest. */
  unfinished(argv: readonly string[], refusal: string): ShellLineVerdict {
    this.program(UNFOLLOWED_PROGRAMS, true);
    this.unresolve("unresolvable_shell_construct", NOT_READ_TO_ITS_END);
    const { unresolved, ...found } = this.verdict(true, argv);
    return {
      ...found,
      unresolved: [{ factor: "unresolvable_shell_construct", detail: NOT_READ_TO_ITS_END }, ...unresolved.filter((entry) => entry.detail !== NOT_READ_TO_ITS_END)],
      unfinished: refusal
    };
  }
  /** Analyse a command line bash will evaluate, with `$0…` from `positional` (if static). */
  async line(text: string, positional: readonly string[] | undefined): Promise<void> {
    if (this.depth > MAX_DEPTH) { this.unresolve("unresolvable_shell_construct", "command lines nested too deeply"); return; }
    const lexed = lexShellLine(text);
    if (lexed.anomalies.length > 0) this.unresolve("unresolvable_shell_construct", `the line cannot be read with certainty (${lexed.anomalies[0]})`);
    if (CODE_VARIABLE_MENTION.test(text)) this.unresolve("unresolvable_shell_construct", "sets a variable bash or the loader runs as code");
    if (LAUNCHER_VARIABLE_ASSIGNMENT.test(text)) this.unresolve("unresolvable_shell_construct", "sets a variable naming a program git, an editor or a pager starts");
    if (/\b(?:shopt|GLOBIGNORE)\b/.test(text)) this.paths.globRelaxed = true;
    if (this.depth === 0 && lexed.anomalies.length === 0) this.spans ??= lexed.spans;
    this.followPipes(lexed.tokens);
    collectShellVariableFacts(lexed.tokens, this.policy.env, this.functionNames().size > 0, this.facts);
    await this.tokens(lexed.tokens, { positional: /\b(?:shift|set)\b/.test(text) ? undefined : positional });
  }

  private async tokens(tokens: readonly ShellToken[], frame: Frame): Promise<void> {
    for (const event of parseShellEvents(tokens)) {
      if (this.denied !== undefined) return;
      await this.event(event, frame);
    }
  }

  /**
   * One event, once per value of each loop variable it uses (`for f in *.log; do rm "$f"; done` is
   * checked for every file the glob names), up to {@link MAX_LOOP_BINDINGS} combinations; past that the
   * variables stay unknown.
   */
  private async event(event: ShellEvent, frame: Frame): Promise<void> {
    const names = [...new Set(variablesRead(event))].filter((name) => this.values.get(name) !== undefined && !this.untracked(name));
    let combos: Array<ReadonlyArray<readonly [string, string]>> = [[]];
    for (const name of names) {
      combos = combos.flatMap((combo) => this.values.get(name)!.map((value) => [...combo, [name, value] as const]));
      if (combos.length > MAX_LOOP_BINDINGS) { combos = [[]]; break; }
    }
    // What the event assigns, over every combination: a value per combination (undefined: not literal).
    const assigned = new Map<string, Set<string> | undefined>();
    for (const combo of combos) {
      if (this.denied !== undefined) return;
      combo.forEach(([name, value]) => this.binding.set(name, value));
      try {
        for (const [name, value] of await this.eventOnce(event, frame, combos.length === 1)) {
          const seen = assigned.has(name) ? assigned.get(name) : new Set<string>();
          assigned.set(name, value === undefined || seen === undefined ? undefined : seen.add(value));
        }
      } finally {
        combo.forEach(([name]) => this.binding.delete(name));
      }
    }
    if (event.kind === "command") this.bind(assigned, event.certain && this.depth === 0 && this.subDepth === 0);
  }

  /**
   * Bind what a command assigned, from here on: a literal `x=5` / `export X=…` value REPLACES the
   * previous values when the command certainly runs, in order, in this shell (`certain`), and joins
   * them otherwise (`true && x=5`, a subshell, a pipeline, a nested line). Untrackable assignments are
   * unknown for the whole line already (`shell-line-variables.ts`).
   */
  private bind(assigned: ReadonlyMap<string, ReadonlySet<string> | undefined>, certain: boolean): void {
    for (const [name, literals] of assigned) {
      const previous = certain ? [] : this.values.has(name) ? this.values.get(name) : this.initialValues(name);
      const next = literals === undefined || previous === undefined ? undefined : [...new Set([...previous, ...literals])];
      this.values.set(name, next !== undefined && next.length <= MAX_LOOP_BINDINGS ? next : undefined);
    }
  }

  /**
   * One event with the current bindings; returns what it assigns (name, literal value or undefined). `single`: the
   * event is read with one binding only, so its words have one value each.
   */
  private async eventOnce(event: ShellEvent, frame: Frame, single = false): Promise<Array<readonly [string, string | undefined]>> {
    const nested: (readonly ShellToken[])[] = [];
    const scope = this.scope(frame, nested);
    if (event.kind === "for") {
      await this.loop(event.name, event.words, frame, scope, nested);
      return [];
    }
    if (event.kind === "arith") {
      if (arithmeticHasSideEffects(event.body)) this.unresolve("unresolvable_shell_construct", "arithmetic with side effects");
      for (const body of event.nested) await this.body(body, frame);
      return [];
    }
    if (event.kind === "data" || event.kind === "pattern") {
      event.words.forEach((word) => this.inspectQuoted(word));
      // `[[ a -eq b ]]`, `[[ -v name ]]`: bash evaluates the operands as arithmetic or a subscript, which runs `$(…)`, whatever
      // the line's layout. Reported to an allowlist only (a denylist or approval sandbox lets the usual tests through).
      if (event.kind === "data" && event.cond === true && event.words.some((word) => COND_EVALUATING_OPERATOR.test(plainText(word) ?? ""))) {
        this.policy.onUnresolvableConstruct?.("`[[ ]]` with -eq, -ne, -lt, -le, -gt, -ge, -v or -R evaluates its operands as arithmetic or a subscript, which runs code");
      }
      const fields = event.words.flatMap((word) => this.fieldsOf(word, scope));
      for (const body of nested) await this.body(body, frame);
      // `[[ -f FILE ]]` opens nothing.
      const mention = event.kind === "data" && event.cond === true ? "asks" : undefined;
      if (event.kind === "data") for (const field of fields) await this.checkPath(field, { mention });
      if (mention !== undefined) this.markMentioned(event.words, event.words.map(() => []), new Set());
      return [];
    }
    const pathFields: ShellFieldInfo[] = [];
    const assigned = new Map<ShellWord, ShellFieldInfo>();
    for (const assignment of event.assignments) {
      this.inspectQuoted(assignment);
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(assignment.parts[0]?.kind === "text" ? assignment.parts[0].text : "")?.[0] ?? "";
      if (CODE_VARIABLES.test(name)) this.unresolve("unresolvable_shell_construct", `${name} is run by bash as code`);
      if (name === "GLOBIGNORE") this.paths.globRelaxed = true;
      const value = expandShellWord(assignment, scope, true).map(shellFieldInfo);
      if (value[0] !== undefined) assigned.set(assignment, value[0]);
      pathFields.push(...value);
      await checkLauncherAssignment(this, name, value[0]?.literal); // `GIT_PAGER='rm f' git log`
    }
    event.words.forEach((word) => this.inspectQuoted(word));
    const expanded = event.words.map((word) => this.fieldsOf(word, scope));
    const fields = expanded.flat();
    const excluded = exclusionOperands(fields);
    const opened: ShellFieldInfo[] = [];
    const redirected: (readonly [ShellRedirect, readonly ShellFieldInfo[]])[] = [];
    let stdin: string | undefined;
    for (const redirect of event.redirects) {
      if (redirect.heredoc !== undefined) {
        const texts: string[] = [];
        for (const part of redirect.heredoc) {
          if (part.kind === "text") texts.push(part.text);
          else if (part.kind === "command-sub" || part.kind === "process-sub") { nested.push(part.body); this.unresolve("unresolvable_shell_construct", "command substitution"); }
          else if (part.kind === "complex-param" || part.kind === "arith") nested.push(...part.nested);
        }
        stdin = texts.join("");
        continue;
      }
      if (redirect.target === undefined) continue;
      this.inspectQuoted(redirect.target);
      const targets = expandShellWord(redirect.target, scope).map(shellFieldInfo);
      if (redirect.op === "<<<") { stdin = targets.map((target) => target.literal ?? "").join(" "); continue; }
      if ((redirect.op === "<&" || redirect.op === ">&") && targets.every((target) => /^(?:\d+-?|-)$/.test(target.literal ?? "x"))) continue;
      opened.push(...targets);
      redirected.push([redirect, targets]);
    }
    for (const body of nested) await this.body(body, frame);
    await this.paths.enterCommand(fields);
    for (const field of pathFields) await this.checkPath(field);
    const git = readsGitObjects(fields.map((field) => field.literal));
    const output = this.output(fields, event.certain, opened);
    const words = fields.map((field) => field.literal);
    const mentions = output === undefined ? new Map<number, ShellMention>() : mentionedWords(words, output);
    const patterns = output === undefined ? (): PatternUse => "yes" : patternUse(words);
    const messages = output === undefined ? new Set<number>() : messageWords(words);
    const refused = this.paths.hit !== undefined;
    for (const [index, field] of fields.entries()) await this.checkPath(field, { excluded: excluded.has(field), git, mention: mentions.get(index), patterns: patterns(index), reopens: mentions.get(index) === "writes" && this.namesOpenFile() });
    for (const [index, mention] of mentions) {
      const text = fields[index]!.literal ?? "";
      if (mention === "asks" && /\s/.test(text)) for (const part of text.split(/\s+/)) await this.checkPath(literalShellField(part), { mention, inText: messages.has(index) });
    }
    this.markMentioned(event.words, expanded, new Set([...mentions.keys()].map((index) => fields[index]!)));
    for (const [redirect, targets] of redirected) {
      const mention = output !== undefined && />/.test(redirect.op) && !/[<]/.test(redirect.op) ? "writes" : undefined;
      for (const field of targets) await this.checkPath(field, { opened: true, mention, reopens: mention !== undefined && this.namesOpenFile() });
      if (mention !== undefined) this.markMentioned([redirect.target!], [targets], new Set(targets));
    }
    if (!refused && this.paths.hit !== undefined) this.instead = insteadOfReading(fields.map((field) => field.literal));
    this.paths.leaveCommand();
    const effectiveStdin = stdin ?? ownField(this.policy, "stdin");
    const outer = this.gitIsCommand;
    this.gitIsCommand = this.depth === 0 && this.subDepth === 0 && path.basename(fields[0]?.literal ?? "") === "git";
    const reported = this.reports;
    try {
      await checkShellPrograms(this, fields, 0, effectiveStdin);
    } finally {
      this.gitIsCommand = outer;
    }
    if (output !== undefined && this.reports === reported) await this.inputText(event.redirects, mentionOfInput(words, output));
    const home = this.param("HOME", { positional: undefined });
    // Only a `cd` that certainly runs here, as bash's own builtin, says where the shell is (`shell-line-paths.ts`).
    const plain = single && event.certain && this.depth === 0 && this.subDepth === 0 && event.assignments.length === 0 && event.redirects.length === 0
      && this.functionNames().size === 0 && !/\b(?:alias|enable)\b/.test(this.rawAll);
    await this.paths.trackCd(fields, home.kind === "text" ? home.text : undefined, /\bCDPATH\b/.test(this.rawAll), plain);
    const out: Array<readonly [string, string | undefined]> = [];
    for (const target of assignmentTargets(event, this.functionNames().size > 0).targets) {
      if (!target.trackable || target.word === undefined || this.untracked(target.name)) continue;
      out.push([target.name, (assigned.get(target.word) ?? expandShellWord(target.word, scope, true).map(shellFieldInfo)[0])?.literal]);
    }
    return out;
  }

  /** Whether the line names an open file: `/dev/fd/3` reads a file that is open for writing. Looked up once for each text. */
  private namesOpenFile(): boolean {
    if (this.openFileFor !== this.rawAll) {
      this.openFileFor = this.rawAll;
      this.openFile = regExpTest(/\/(?:dev|proc)\b(?!\/null\b)/, this.rawAll.replace(/['"\\]/g, ""));
    }
    return this.openFile;
  }

  /** A variable's possible values before the line assigns it: its environment value, if it has one. */
  private initialValues(name: string): readonly string[] | undefined {
    const value = this.param(name, { positional: undefined });
    return value.kind === "text" ? [value.text] : undefined;
  }

  /** Walk command-bearing zsh syntax that the bash-shaped lexer cannot expose as a command word. */
  async zshOnlyConstructs(text: string): Promise<void> {
    for (const construct of zshOnlyConstructs(text)) {
      this.unresolve("unresolvable_shell_construct", construct.detail);
      if (construct.body !== undefined && !this.isDenied()) {
        await this.line(construct.body, undefined);
        if (!this.isDenied()) await this.zshOnlyConstructs(construct.body);
      }
    }
  }

  /**
   * A zsh line this walk cannot read the way zsh does: a denied program named anywhere in it is refused
   * (`ls *(e[rm f])`, `noglob rm f`, `=rm f`, `repeat 2 rm f`), however zsh would reach it.
   */
  zshDeniedNames(text: string): void {
    for (const name of zshProgramCandidates(text)) {
      if (this.denied !== undefined) return;
      // `zf_rm`, `zf_mv`, … are zsh/files builtins doing what the program after `zf_` does.
      const program = this.policy.deniedProgram(name) ? name : name.startsWith("zf_") && this.policy.deniedProgram(name.slice(3)) ? name.slice(3) : undefined;
      if (program !== undefined) this.deny(program, "named in zsh syntax the guard cannot read");
    }
  }

  /** A substitution body (`$(…)`, `<(…)`, inside `${…}` or `$((…))`): a subshell, walked in place. */
  private async body(tokens: readonly ShellToken[], frame: Frame): Promise<void> {
    this.subDepth += 1;
    try {
      await this.tokens(tokens, frame);
    } finally {
      this.subDepth -= 1;
    }
  }

  /** Record the values a `for` variable takes: literal words, and globs expanded as bash would. */
  private async loop(name: string, words: readonly ShellWord[] | undefined, frame: Frame, scope: ShellExpansionScope, nested: (readonly ShellToken[])[]): Promise<void> {
    if (words === undefined) { this.setLoop(name, frame.positional?.slice(1)); return; }
    words.forEach((word) => this.inspectQuoted(word));
    const fields = words.flatMap((word) => this.fieldsOf(word, scope));
    for (const body of nested) await this.body(body, frame);
    for (const field of fields) await this.checkPath(field);
    let values: string[] | undefined = [];
    for (const field of fields) {
      const found = await this.paths.loopValues(field);
      if (found === undefined) { values = undefined; break; }
      values.push(...found);
    }
    this.setLoop(name, values !== undefined && values.length <= MAX_LOOP_BINDINGS ? values : undefined);
  }

  private setLoop(name: string, values: readonly string[] | undefined): void {
    const previous = this.values.get(name);
    const merged = this.values.has(name) ? (previous !== undefined && values !== undefined ? [...new Set([...previous, ...values])] : undefined) : values;
    this.values.set(name, merged !== undefined && merged.length <= MAX_LOOP_BINDINGS ? merged : undefined);
  }

  private scope(frame: Frame, nested: (readonly ShellToken[])[]): ShellExpansionScope {
    const spend = (cost: number): void => {
      this.readingCost += cost;
      if (this.readingCost > MAX_READING_COST) throw new ReadingStopped();
    };
    return {
      spend,
      param: (name) => {
        const value = this.param(name, frame);
        spend(charactersIn(value));
        return value;
      },
      nested: (body) => { nested.push(body); },
      unresolved: (factor, detail) => this.unresolve(factor, detail),
      ifsMayChange: /\bIFS\b/.test(this.rawAll)
    };
  }

  /** A word's fields. A word with nothing to fill in reads the same each time around a loop, so it is read once. */
  private fieldsOf(word: ShellWord, scope: ShellExpansionScope): readonly ShellFieldInfo[] {
    const known = this.literalFields.get(word);
    if (known !== undefined) {
      scope.spend?.(KNOWN_WORD_COST);
      return known;
    }
    const fields = expandShellWord(word, scope).map(shellFieldInfo);
    if (word.parts.every((part) => part.kind === "text" && !part.text.includes("~"))) this.literalFields.set(word, fields);
    return fields;
  }
  private param(name: string, frame: Frame): ShellParamValue {
    const unknown: ShellParamValue = { kind: "unknown" };
    if (/^[0-9]+$/.test(name)) {
      // Inside a function body `$1…` are the CALL's arguments, which this walk does not track.
      if (frame.positional === undefined || this.functionNames().size > 0) return unknown;
      const index = Number(name);
      return { kind: "text", text: index === 0 ? frame.positional[0] ?? "bash" : frame.positional[index] ?? "" };
    }
    if (name === "@" || name === "*") return frame.positional === undefined || this.functionNames().size > 0 ? unknown : { kind: "fields", fields: frame.positional.slice(1) };
    if (name === "#" || name === "?" || name === "$" || name === "!") return { kind: "digits" };
    if (name === "-" || name === "_" || this.untracked(name)) return unknown;
    // `cd` changes both, and a static `cd` target is followed only for paths, not for these values.
    if ((name === "PWD" || name === "OLDPWD") && /\b(?:cd|pushd|popd)\b/.test(this.rawAll)) return unknown;
    const bound = this.binding.get(name);
    if (bound !== undefined) return { kind: "text", text: bound };
    if (this.values.has(name)) return unknown;
    if (name === "PWD") return { kind: "text", text: this.policy.cwd };
    const value = this.policy.env[name];
    if (value !== undefined) return { kind: "text", text: value };
    return DIGIT_VARIABLES.has(name) ? { kind: "digits" } : unknown;
  }

  /** Where the output of a command of the line goes, for {@link mentionedWords}; undefined when that, or its name, is not certain. */
  private output(fields: readonly ShellFieldInfo[], certain: boolean, opened: readonly ShellFieldInfo[]): Parameters<typeof mentionedWords>[1] | undefined {
    const words = fields.map((field) => field.literal);
    this.renamed ||= /^(?:alias|hash|enable)$/.test(words.find((word) => word !== "command" && word !== "builtin") ?? "");
    if (this.renamed || this.functionNames().size > 0 || regExpTest(/[<>]\(|\bcoproc\b|\bPATH=/, this.rawAll)) return undefined;
    const shown = this.subDepth === 0 && ((certain && this.depth === 0) || !this.piped);
    return { shown, listed: shown && !this.kept && opened.every((target) => target.literal === "/dev/null"), reused: this.written.some((file) => this.namedAgain(file)) };
  }

  /** Whether a file the line writes stands in it a second time, where a program may read the names back. */
  private namedAgain(file: string | undefined): boolean {
    if (file === undefined) return true;
    if (this.againFor !== this.rawAll) { this.againFor = this.rawAll; this.again.clear(); }
    let again = this.again.get(file);
    if (again === undefined) {
      const name = path.basename(file).replace(/[^\w]/g, "\\$&");
      again = [...this.rawAll.matchAll(new RegExp(`(?<![\\w.-])${name}(?![\\w-])`, "g"))].length > 1;
      this.again.set(file, again);
    }
    return again;
  }

  private followPipes(tokens: readonly ShellToken[]): void {
    const readers = tokens.flatMap((token, index) => {
      if (token.kind !== "op" || !/^\|&?$/.test(token.op)) return [];
      const rest = tokens.slice(index + 1);
      const end = rest.findIndex((next) => next.kind === "op");
      return [rest.slice(0, end < 0 ? undefined : end).map((next) => (next.kind === "word" ? plainText(next) : undefined))];
    });
    this.piped ||= readers.some((words) => !showsItsInput(words));
    const written = tokens.flatMap((token) => (token.kind === "redirect" && token.op.includes(">") ? [token.target === undefined ? undefined : plainText(token.target)] : []));
    this.written.push(...written.filter((file) => !/^(?:\/dev\/(?:null|stdout|stderr)|[12]|-)$/.test(file ?? "")).map((file) => (/^\d+$/.test(file ?? "") ? undefined : file)));
    this.kept ||= readers.length > 0 && this.written.length > 0;
    for (const [name, ...files] of readers) if (name === "tee") { this.kept = true; this.written.push(...files.filter((file) => !file?.startsWith("-"))); }
  }

  /** The here-documents of a command that does not run them as code: `mention` says what it does with their text. */
  private async inputText(redirects: readonly ShellRedirect[], mention: ShellMention): Promise<void> {
    for (const { heredoc, target } of redirects) {
      const span = target === undefined ? undefined : this.spans?.get(target);
      if (heredoc === undefined || span === undefined || this.depth > 0 || this.subDepth > 0) continue;
      if (!heredoc.every((part) => part.kind === "text")) continue;
      const text = heredoc.map((part) => (part.kind === "text" ? part.text : "")).join("");
      if (mention === "asks") for (const word of new Set(text.split(WORD_BREAK))) await this.checkPath(literalShellField(word), { mention, inText: true });
      this.mentioned.push(span);
    }
  }

  /** Remember the words whose every field is a mention, unless a substitution in one runs a command. */
  private markMentioned(words: readonly ShellWord[], expanded: readonly (readonly ShellFieldInfo[])[], mentions: ReadonlySet<ShellFieldInfo>): void {
    if (this.depth > 0 || this.subDepth > 0) return;
    for (const [index, word] of words.entries()) {
      const span = this.spans?.get(word);
      const plain = word.parts.every((part) => part.kind === "text" || (part.kind === "param" && part.quoted) || (part.kind === "command-sub" && showsOnlyText(part.body)));
      if (span !== undefined && plain && expanded[index]!.every((field) => mentions.has(field) && (field.literal !== undefined || field.unknown))) this.mentioned.push(span);
    }
  }

  /** The line with a blank for each word remembered so. Line breaks stay, so every other word keeps its line. */
  unmentionedText(text: string): string {
    const pieces: string[] = [];
    let at = 0;
    for (const [start, end] of [...this.mentioned].sort((a, b) => a[0] - b[0])) {
      if (end <= at) continue;
      const from = Math.max(start, at);
      pieces.push(text.slice(at, from), text.slice(from, end).replace(/[^\n]/g, " "));
      at = end;
    }
    return pieces.join("") + text.slice(at);
  }

  /** Names the line defines as functions (`f() …`, `function f …`), anywhere in it. */
  functionNames(): ReadonlySet<string> {
    if (this.functionsFor !== this.rawAll) {
      this.functionsFor = this.rawAll;
      this.functions = collectFunctionNames(this.rawAll);
    }
    return this.functions;
  }

  /** The line changes `name` in a way the guard cannot follow (`read x`, a nameref, `x+=…` …). */
  private untracked(name: string): boolean {
    return this.facts.all || this.facts.unknown.has(name);
  }

  /** Quoted text holding `$(` or a backtick is data now, but arithmetic, `eval` or `PS4` can run it. */
  private inspectQuoted(word: ShellWord): void {
    if (word.parts.some((part) => part.kind === "text" && part.quoted && QUOTED_SUBSTITUTION.test(part.text))) {
      this.unresolve("unresolvable_shell_construct", "quoted text holds a command that a later evaluation could run");
    }
  }

  /** A command line built from words (`eval a b`, `bash -c STRING`): analysed when static, and always reported. */
  async nestedText(words: readonly (string | undefined)[], positional: readonly string[] | undefined, why: string): Promise<void> {
    this.unresolve("unresolvable_shell_construct", why);
    if (words.some((word) => word === undefined)) return;
    const text = words.join(" ");
    this.rawAll += `\n${text}`;
    this.depth += 1;
    try {
      await this.line(text, positional);
    } finally {
      this.depth -= 1;
    }
  }

  isDenied(): boolean {
    return this.denied !== undefined;
  }

  deniedProgram(program: string): boolean {
    return this.policy.deniedProgram(program);
  }

  deny(program: string, via?: string): void {
    if (this.policy.askProgram?.(program) === true) {
      this.unresolve("confined_file_delete", `runs ${via ?? program}, which deletes files — asked every time; the shell is kernel-confined and .git is write-protected, so committed work can be restored, but untracked or uncommitted files it deletes cannot`);
      return;
    }
    this.denied ??= { program, ...(via !== undefined ? { via } : {}) };
  }

  unresolve(factor: ShellLineUnresolvedFactor, detail: string, file?: string): void {
    if (factor === "unresolvable_shell_construct") { this.reports += 1; this.policy.onUnresolvableConstruct?.(detail); }
    const key = `${factor}:${detail}:${file ?? ""}`;
    if (!this.unresolved.has(key) && this.unresolved.size < MAX_UNRESOLVED) this.unresolved.set(key, { factor, detail, ...(file !== undefined ? { path: file } : {}) });
  }

  private async checkPath(field: ShellFieldInfo, options?: { readonly opened?: boolean; readonly excluded?: boolean; readonly git?: boolean; readonly mention?: ShellMention | undefined; readonly patterns?: PatternUse; readonly inText?: boolean; readonly reopens?: boolean }): Promise<void> {
    if (this.denied === undefined) await this.paths.check(field, options);
  }
}

/** Whether a substitution is `cat` with a here-document that expands nothing, which is how a message of several lines is often written. */
function showsOnlyText(body: readonly ShellToken[]): boolean {
  const tokens = body.filter((token) => token.kind !== "op" || token.op !== "\n");
  const [command, input] = tokens;
  return tokens.length === 2 && command?.kind === "word" && plainText(command) === "cat" && input?.kind === "redirect" && input.heredoc?.every((part) => part.kind === "text") === true;
}
const NOT_READ_TO_ITS_END = "the line could not be checked to its end";
/** Leaves the walk of a line past {@link MAX_READING_COST}. */
class ReadingStopped extends Error {}
/** The refusal of a line past {@link MAX_READING_COST}, where nobody can be asked. */
const TOO_LONG_TO_CHECK =
  "The command line is too long to check once its variables and loops are filled in, so it was not run. "
  + "Save it as a script file and run that file, or split it into shorter commands.";
/** The same for a line with more levels than the readers can follow. */
const NESTED_TOO_DEEPLY =
  "The command line is nested too deeply to check, so it was not run. "
  + "Save it as a script file and run that file, or split it into shorter commands.";
