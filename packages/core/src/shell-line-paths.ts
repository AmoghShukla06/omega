/**
 * @module shell-line-paths
 *
 * The PATH half of the shell-line guard: does an expanded word or redirect target name a protected
 * path once bash has expanded it?
 *
 * - A literal is resolved from every directory the line may be in by then — the starting cwd, and
 *   each static `cd`/`pushd` target earlier in the line (both branches of `&&`/`||` count) — both
 *   lexically and the way the kernel resolves `..` through a symlink; each result goes through the
 *   sandbox's own protected-path matcher (which realpaths it). A path glued to an option counts too:
 *   `--file=.env`, `-f.env`.
 * - A glob is expanded against the disk with bash's rules and every match is checked like a literal;
 *   independently, a pattern that could name a protected path by its spelling is
 *   treated as naming it (`.en?` names `.env`; `s?crets` names `secrets`).
 * - A QUOTED pattern (`'./.git/*'`) is not globbed by bash: the program receives the characters. If
 *   they name no existing file but sit under a protected path, the program itself may expand them
 *   (`find -path`, `zip -x`, `tar --exclude`), so the line is asked about (`unresolvable_path_shape`)
 *   rather than refused — and not at all when the word is an EXCLUSION (`find -not -path P`, `-path P
 *   -prune`, `--exclude=P`, `zip -x P`), which only keeps the program away from the protected path.
 *   A redirect target is opened by bash itself as written, so it is always checked as a plain path.
 * - A word whose value is unknown, or a relative path after a `cd` whose target is not static: reported
 *   as `unresolvable_path_shape` for the approval gate.
 * - The guard looks at a bounded number of paths and directories per line. Past that, the rest of the
 *   line was never checked, so with protected paths set it counts as naming one: the line is refused.
 */
import { access, constants, lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { ShellField } from "./shell-line-expand.js";
import { expandGlobOnDisk, fieldGlobSegments, normalizeGlobSegments, patternCouldReference, type GlobBudget, type GlobSegment } from "./shell-line-glob.js";
import type { SandboxCommandUnresolved } from "./types.js";

export interface ShellFieldInfo {
  readonly field: ShellField;
  /** The exact text when the field has no wildcard and no unknown part. */
  readonly literal?: string;
  readonly unknown: boolean;
}

export function shellFieldInfo(field: ShellField): ShellFieldInfo {
  const unknown = field.pieces.some((piece) => piece.kind === "unknown");
  if (unknown || fieldGlobSegments(field.pieces) !== undefined) return { field, unknown };
  return { field, literal: field.pieces.map((piece) => (piece.kind === "lit" ? piece.text : "")).join(""), unknown: false };
}

/** A word that reaches the program exactly as given (a direct argv entry: no shell, no globbing). */
export function literalShellField(text: string): ShellFieldInfo {
  return { field: { pieces: [{ kind: "lit", text, glob: false }], unstable: false }, literal: text, unknown: false };
}

export interface ShellPathPolicy {
  readonly protectedPathOf?: (absolutePath: string) => Promise<string | undefined>;
  readonly protectedTargets?: readonly { readonly path: string; readonly matched: string }[];
  readonly signal?: AbortSignal;
}

type Report = (factor: SandboxCommandUnresolved["factor"], detail: string) => void;

/**
 * Programs that change their own working directory before they open their operands: `env -C DIR`, `git -C DIR`,
 * `make -C DIR`, `tar -C DIR`, `sudo -D DIR`, `pnpm -C DIR`, `ninja -C DIR`, `go -C DIR`, `cargo -C DIR`, `meson -C DIR`.
 */
const CHDIR_PROGRAMS = new Set(["env", "git", "make", "gmake", "bmake", "tar", "gtar", "bsdtar", "sudo", "pnpm", "ninja", "go", "cargo", "meson"]);
/** Long options naming that directory, and their abbreviations (`--dir=`, `--ch`): getopt takes any unique prefix. */
const CHDIR_LONG = ["directory", "chdir", "dir"];
/** Builtins that can move the shell, or run code in it, where no plain `cd DIR` shows. */
const SHELL_STATE_PROGRAMS = new Set(["cd", "pushd", "popd", "builtin", "command", "source", ".", "eval", "exec", "trap", "mapfile", "readarray", "enable"]);
/**
 * The most directories the guard follows at once, for the line (`cd`) or for one command (`-C` hops). Each hop is
 * followed from every directory before it, so the set can double per hop; past this the guard gives up on the line.
 */
const MAX_DIRECTORIES = 1_024;
/** What a refusal names when the guard gave up: the part of the line it did not check may name any protected path. */
const UNCHECKED = "unknown, because the line names more paths or directories than can be checked (split it into shorter commands)";

export class ShellPathTracker {
  private readonly cwds = new Set<string>();
  /** Where the current command's program moves to (`-C DIR`): its operands resolve from there too. */
  private commandCwds: string[] = [];
  private cwdUnknown = false;
  /** Where the shell is after a plain `cd DIR` that is the line's first command, until something may move it again. */
  private only: string[] | undefined;
  private walked = false;
  /** bash's leading-dot rule is off (`shopt -s dotglob`, `GLOBIGNORE`): `*` may match `.env`. */
  globRelaxed = false;
  /** The literal words already checked from the directories the line may be in: a loop's repeated words cost one check. */
  private readonly checked = new Set<string>();
  /** The first protected path found, or {@link UNCHECKED} once the guard gave up on a line that has paths to protect. */
  hit: { readonly matched: string } | undefined;
  /**
   * The line's ONE budget of filesystem work: directory entries a glob lists, and every path resolved or checked. Past
   * it nothing more is looked at, and the guard gives up on the line ({@link giveUp}).
   */
  private readonly budget: GlobBudget;

  constructor(private readonly policy: ShellPathPolicy, private readonly report: Report) {
    this.budget = { entries: 0, maxEntries: 20_000, ...(policy.signal !== undefined ? { signal: policy.signal } : {}) };
  }

  /** The rest of the line goes unchecked: report it, and refuse it when there are paths to protect (fail closed). */
  private giveUp(detail: string): void {
    this.report("unresolvable_path_shape", detail);
    if (this.policy.protectedPathOf !== undefined) this.hit ??= { matched: UNCHECKED };
  }

  /** Spend `count` steps of the budget; false, and the guard gives up, once it is spent. */
  private spend(count: number): boolean {
    this.budget.entries += count;
    if (this.budget.entries <= this.budget.maxEntries) return true;
    this.giveUp("more paths than the guard reads for one line");
    return false;
  }

  /** {@link expandGlobOnDisk} within the line's budget. A cancelled command is not refused: it never runs. */
  private async expand(base: string, segments: readonly GlobSegment[]): Promise<string[] | "overflow"> {
    const matches = await expandGlobOnDisk(base, segments, !this.globRelaxed, this.budget);
    if (matches === "overflow") {
      const detail = "a glob too large to expand in advance";
      if (this.policy.signal?.aborted === true) this.report("unresolvable_path_shape", detail);
      else this.giveUp(detail);
    }
    return matches;
  }

  async addCwd(directory: string): Promise<void> {
    if (this.cwds.has(directory)) return;
    if (this.cwds.size >= MAX_DIRECTORIES) { this.giveUp("more directory changes than the guard follows"); return; }
    if (!this.spend(1)) return;
    this.cwds.add(directory);
    const real = await realpath(directory).catch(() => undefined);
    if (real !== undefined) this.cwds.add(real);
  }

  /**
   * Check one expanded field, the way the file it names would be opened. `opened`: a redirect target,
   * which bash opens exactly as written. `excluded`: an exclusion operand ({@link exclusionOperands}).
   */
  async check(field: ShellFieldInfo, options: { readonly opened?: boolean; readonly excluded?: boolean } = {}): Promise<void> {
    const protectedPathOf = this.policy.protectedPathOf;
    if (protectedPathOf === undefined || this.hit !== undefined) return;
    if (field.unknown) { this.report("unresolvable_path_shape", "a word whose value is known only when the line runs"); return; }
    if (field.literal !== undefined) {
      const seen = `${options.opened === true}:${options.excluded === true}:${field.literal}`;
      if (this.commandCwds.length === 0 && this.checked.has(seen)) return;
      const equals = field.literal.indexOf("=");
      const glued = /^-[^-]/.test(field.literal) ? field.literal.slice(2) : "";
      const candidates = [field.literal.startsWith("-") ? "" : field.literal, equals > 0 ? field.literal.slice(equals + 1) : "", glued];
      const pattern = options.opened !== true && /[*?[]/.test(field.literal);
      for (const candidate of candidates.filter((entry) => entry.length > 0)) {
        for (const absolute of await this.resolve(candidate)) {
          if (!this.spend(1)) return;
          const matched = await protectedPathOf(absolute);
          if (matched === undefined) continue;
          if (pattern && !(await lstat(absolute).then(() => true, () => false))) {
            if (options.excluded !== true) this.report("unresolvable_path_shape", "a quoted pattern under a protected path, which the program it is given may expand");
            continue;
          }
          this.hit = { matched };
          return;
        }
      }
      if (this.commandCwds.length === 0) this.checked.add(seen);
      return;
    }
    const glob = fieldGlobSegments(field.field.pieces);
    if (glob === undefined) return;
    if (!glob.absolute && this.cwdUnknown) this.report("unresolvable_path_shape", "a relative path after a cd the guard cannot follow");
    for (const base of glob.absolute ? ["/"] : [...this.cwds, ...this.commandCwds]) {
      const matches = await this.expand(base, glob.segments); // a match costs no more than the entry it was read from
      if (matches !== "overflow") for (const match of matches) {
        const matched = await protectedPathOf(path.resolve(match));
        if (matched !== undefined) { this.hit = { matched }; return; }
      }
      const pattern = normalizeGlobSegments(base, glob.segments);
      const target = (this.policy.protectedTargets ?? []).find((entry) => patternCouldReference(pattern, entry.path, !this.globRelaxed));
      if (target !== undefined) this.hit = { matched: target.matched };
      if (target !== undefined || matches === "overflow") return;
    }
  }

  /** The values `for x in WORD` gives `x`: the literal, or what bash's glob expands to. */
  async loopValues(field: ShellFieldInfo): Promise<string[] | undefined> {
    if (field.literal !== undefined) return [field.literal];
    const glob = field.unknown ? undefined : fieldGlobSegments(field.field.pieces);
    if (glob === undefined || field.field.pieces.some((piece) => piece.kind === "digits")) return undefined;
    const base = glob.absolute ? "/" : [...this.cwds][0]!;
    const matches = await this.expand(base, glob.segments);
    if (matches === "overflow") return undefined;
    if (matches.length === 0) return [field.field.pieces.map((piece) => (piece.kind === "lit" ? piece.text : "")).join("")];
    return matches.map((match) => (glob.absolute ? match : path.relative(base, match)));
  }

  /**
   * Every directory the line may be in at this point (the caller looks at each, so each costs a step), or undefined after
   * a `cd` the guard cannot follow. `command`: asked for a program that is itself a top-level command of the line
   * (`cd nested && git commit`), which starts where the shell is: after a plain first `cd DIR`, only there.
   */
  possibleCwds(command = false): readonly string[] | undefined {
    if (this.cwdUnknown) return undefined;
    if (command && this.only !== undefined) return this.only;
    return this.spend(this.cwds.size) ? [...this.cwds] : undefined;
  }

  /**
   * Before one command's words are checked: the directories its program moves to (`env -C config cat master.key`
   * reads `config/master.key`). Each `-C` hop is followed from every directory the line may be in, and from the hops
   * before it (`git -C a -C b`, `tar -C a … -C b`). Past {@link MAX_DIRECTORIES}, or the budget, the guard gives up on
   * the line. True when the command has one.
   */
  async enterCommand(fields: readonly ShellFieldInfo[]): Promise<boolean> {
    this.commandCwds = [];
    if (this.policy.protectedPathOf === undefined || this.hit !== undefined) return false;
    const at = fields.findIndex((field) => field.literal !== undefined && CHDIR_PROGRAMS.has(path.basename(field.literal)));
    if (at < 0) return false;
    const sudo = fields.some((field) => field.literal !== undefined && path.basename(field.literal) === "sudo");
    let bases = [...this.cwds];
    for (let i = at + 1; i < fields.length; i += 1) {
      const word = fields[i]!.literal ?? "";
      const long = /^--([a-z-]+)(?:=(.*))?$/su.exec(word);
      const short = /^-[A-Za-z]*?([CD])(.*)$/su.exec(word); // `-D` moves only sudo; elsewhere it defines (`cmake -DNAME=1`)
      let value: ShellFieldInfo | undefined;
      if (long !== null && long[1]!.length >= 2 && CHDIR_LONG.some((name) => name.startsWith(long[1]!))) {
        value = long[2] !== undefined ? literalShellField(long[2]) : fields[++i];
      } else if (short !== null && (short[1] === "C" || sudo)) {
        value = short[2]!.length > 0 ? literalShellField(short[2]!) : fields[++i];
      } else continue;
      if (value?.literal === undefined) continue; // a word known only when the line runs is reported when it is checked
      if (bases.length * 3 > MAX_DIRECTORIES) { // a hop can add two directories per base
        this.giveUp("more directory changes in one command than the guard follows");
        return false;
      }
      if (!this.spend(bases.length)) return false;
      const next = new Set(bases);
      for (const base of bases) {
        const directory = path.resolve(base, value.literal);
        next.add(directory);
        const real = await realpath(directory).catch(() => undefined);
        if (real !== undefined) next.add(real);
      }
      bases = [...next];
    }
    this.commandCwds = bases.filter((base) => !this.cwds.has(base));
    return this.commandCwds.length > 0;
  }

  /** After one command's words were checked. */
  leaveCommand(): void {
    this.commandCwds = [];
  }

  /**
   * After `cd DIR` / `pushd DIR`, later relative paths may resolve from DIR too. Called for every command of the line.
   * `plain`: the command certainly runs, once, in this shell, with no assignment or redirect of its own; when it is the
   * line's first command and reads `cd DIR` into a directory that exists, the shell is in DIR afterwards.
   */
  async trackCd(fields: readonly ShellFieldInfo[], home: string | undefined, cdPathSet: boolean, plain = false): Promise<void> {
    const first = !this.walked;
    this.walked = true;
    const program = fields[0]?.literal;
    if (fields.length > 0 && (program === undefined || SHELL_STATE_PROGRAMS.has(program))) this.only = undefined;
    let i = program === "builtin" || program === "command" ? 1 : 0;
    const name = fields[i]?.literal;
    if ((name !== "cd" && name !== "pushd") || this.policy.protectedPathOf === undefined || this.hit !== undefined) return;
    this.checked.clear(); // a word may name another file from the new directory
    i += 1;
    while (fields[i]?.literal?.startsWith("-") === true && fields[i]!.literal !== "-") i += 1;
    const target = fields[i];
    if (target?.literal === "-") return; // a directory the set already holds
    const text = target === undefined ? home : target.literal;
    if (text === undefined || cdPathSet) this.cwdUnknown = true;
    if (text === undefined) return;
    for (const base of [...this.cwds]) await this.addCwd(path.resolve(base, text));
    const options = fields.slice(1, i).map((field) => field.literal ?? "");
    if (!first || !plain || name !== "cd" || fields.length !== i + 1 || !options.every((option) => PLAIN_CD_OPTIONS.has(option))) return;
    const base = [...this.cwds][0]!; // the line's own directory: nothing ran before this cd
    if (!(await enters(path.resolve(base, text)))) return; // the cd fails and the shell stays
    this.only = [];
    for (const directory of [path.resolve(base, text), await physical(base, text)]) {
      this.only.push(directory, await realpath(directory).catch(() => directory));
    }
  }

  /** Every absolute path a word can name: from each possible cwd, lexically and through symlinked `..`. */
  private async resolve(candidate: string): Promise<string[]> {
    if (!path.isAbsolute(candidate) && this.cwdUnknown) this.report("unresolvable_path_shape", "a relative path after a cd the guard cannot follow");
    const out = new Set<string>();
    const parents = candidate.split("/").filter((segment) => segment === "..").length; // `physical` reads one real path per `..`
    for (const base of path.isAbsolute(candidate) ? ["/"] : [...this.cwds, ...this.commandCwds]) {
      out.add(path.resolve(base, candidate));
      if (parents > 0 && this.spend(parents)) out.add(await physical(base, candidate));
    }
    return [...out];
  }
}

const FIND_NAME_TESTS = new Set(["-path", "-ipath", "-name", "-iname", "-wholename", "-iwholename", "-regex", "-iregex"]);
const EXCLUDE_ATTACHED = /^--(?:exclude|exclude-dir|ignore|ignore-dir)=/;
const EXCLUDE_OPTION = /^--(?:exclude|exclude-dir|ignore|ignore-dir)$/;

/**
 * The words of one command that only EXCLUDE paths from what a program walks: `find … -not -path P`
 * / `! -name P`, `find … -path P -prune`, `--exclude=P` / `--exclude P` (and `-dir`, `--ignore`), and
 * `zip … -x P…`. Used only for quoted patterns (see {@link ShellPathTracker.check}).
 */
export function exclusionOperands(fields: readonly ShellFieldInfo[]): Set<ShellFieldInfo> {
  const out = new Set<ShellFieldInfo>();
  const zip = fields.some((field) => field.literal !== undefined && path.basename(field.literal) === "zip");
  for (let i = 0; i < fields.length; i += 1) {
    const word = fields[i]!.literal;
    const next = fields[i + 1];
    if (word === undefined) continue;
    if ((word === "-not" || word === "!") && FIND_NAME_TESTS.has(next?.literal ?? "") && fields[i + 2] !== undefined) out.add(fields[i + 2]!);
    else if (FIND_NAME_TESTS.has(word) && next !== undefined && fields[i + 2]?.literal === "-prune") out.add(next);
    else if (EXCLUDE_ATTACHED.test(word)) out.add(fields[i]!);
    else if (EXCLUDE_OPTION.test(word) && next !== undefined) out.add(next);
    else if (zip && (word === "-x" || word === "--exclude")) {
      for (let j = i + 1; j < fields.length && fields[j]!.literal?.startsWith("-") !== true; j += 1) out.add(fields[j]!);
    }
  }
  return out;
}

const PLAIN_CD_OPTIONS = new Set(["-L", "-P", "--"]);

/** Whether `cd` into `directory` succeeds: it is a directory the shell may search. */
async function enters(directory: string): Promise<boolean> {
  const isDirectory = await stat(directory).then((info) => info.isDirectory(), () => false);
  return isDirectory && (await access(directory, constants.X_OK).then(() => true, () => false));
}

/** Resolve `candidate` from `base` the way the kernel does: `..` leaves the REAL parent of a symlink. */
export async function physical(base: string, candidate: string): Promise<string> {
  let current = path.isAbsolute(candidate) ? path.parse(candidate).root : base;
  for (const segment of candidate.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") current = path.dirname(await realpath(current).catch(() => current));
    else current = path.join(current, segment);
  }
  return current;
}
