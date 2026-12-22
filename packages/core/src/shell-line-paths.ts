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
 *   `--file=.env`, `-f.env`; so does one after `@`, in a `file:` address, in git's `REV:FILE`, in quoted code, and the source of a volume mapping.
 * - A glob is expanded against the disk with bash's rules and every match is checked like a literal;
 *   independently, a pattern that could name a protected path by its spelling is
 *   treated as naming it (`.en?` names `.env`; `s?crets` names `secrets`).
 * - A QUOTED pattern (`'./.git/*'`) is not globbed by bash: the program receives the characters. If
 *   they name no existing file but sit under a protected path, the program itself may expand them
 *   (`find -path`, `zip -x`, `tar --exclude`), so the line is asked about (`unresolvable_path_shape`)
 *   rather than refused — and not at all when the word is an EXCLUSION (`find -not -path P`, `-path P
 *   -prune`, `--exclude=P`, `zip -x P`), which only keeps the program away from the protected path.
 *   A redirect target is opened by bash itself as written, so it is always checked as a plain path.
 * - A word whose value is unknown, a glob too large to expand, a relative path after a `cd` whose
 *   target is not static: reported as `unresolvable_path_shape` for the approval gate.
 * - A path or glob through a process's `/proc/P/root` or `/proc/P/cwd` link is also checked as the
 *   path it names from `/` or from the cwd (`/proc/self/root/w/.env` as `/w/.env`), which a container
 *   path does not reach through the host's own `/proc`.
 */
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { ShellField } from "./shell-line-expand.js";
import type { ShellMention } from "./shell-line-mentions.js";
import { expandGlobOnDisk, fieldGlobSegments, literalSegments, normalizeGlobSegments, patternCouldReference, procLinkPaths, procLinkPatterns, type GlobBudget, type GlobSegment } from "./shell-line-glob.js";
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
  /** The workspace: git reads `REV:FILE` from the top of a repository, a folder between the command's and this one. */
  readonly root?: string;
  readonly protectedPathOf?: (absolutePath: string) => Promise<string | undefined>;
  readonly protectedTargets?: readonly { readonly path: string; readonly matched: string }[];
  readonly protectedPaths?: readonly string[];
  readonly signal?: AbortSignal;
  /** See {@link GlobBudget.directoryOnHost}: a Docker run lists its workspace, and reads each `..`, through the links the container follows. */
  readonly directoryOnHost?: (directory: string) => Promise<string | undefined>;
}

type Report = (factor: SandboxCommandUnresolved["factor"], detail: string) => void;

export class ShellPathTracker {
  private readonly cwds = new Set<string>();
  /** How many of {@link cwds} are the directory the line starts in, as given and as it really is. */
  private startsIn = 0;
  private cwdUnknown = false;
  /** bash's leading-dot rule is off (`shopt -s dotglob`, `GLOBIGNORE`): `*` may match `.env`. */
  globRelaxed = false;
  /** The first protected path found; `inWord`: read out of a longer word ({@link namedPlaces}). */
  hit: { readonly matched: string; readonly inWord?: boolean } | undefined;
  private readonly budget: GlobBudget;

  constructor(private readonly policy: ShellPathPolicy, private readonly report: Report) {
    this.budget = { entries: 0, maxEntries: 20_000, ...(policy.signal !== undefined ? { signal: policy.signal } : {}), ...(policy.directoryOnHost !== undefined ? { directoryOnHost: policy.directoryOnHost } : {}) };
  }

  async addCwd(directory: string): Promise<void> {
    this.cwds.add(directory);
    for (const real of [await realpath(directory).catch(() => undefined), await this.policy.directoryOnHost?.(directory)]) {
      if (real !== undefined) this.cwds.add(real);
    }
    this.startsIn ||= this.cwds.size;
  }

  /**
   * Check one expanded field, the way the file it names would be opened. `opened`: a redirect target,
   * which bash opens exactly as written. `excluded`: an exclusion operand ({@link exclusionOperands}). `git`: a word of a command
   * that {@link readsGitObjects}. `mention`: a word that names no file the command reads ({@link mentionedWords}); it counts only
   * when it is itself one of the policy's `protectedPaths`.
   */
  async check(field: ShellFieldInfo, options: { readonly opened?: boolean; readonly excluded?: boolean; readonly git?: boolean; readonly mention?: ShellMention | undefined } = {}): Promise<void> {
    const protectedPathOf = this.policy.protectedPathOf;
    if (protectedPathOf === undefined || this.hit !== undefined) return;
    if (field.unknown) { this.report("unresolvable_path_shape", "a word whose value is known only when the line runs"); return; }
    if (field.literal !== undefined) {
      const equals = field.literal.indexOf("=");
      const glued = /^-[^-]/.test(field.literal) ? field.literal.slice(2) : "";
      const candidates = [field.literal.startsWith("-") ? "" : field.literal, equals > 0 ? field.literal.slice(equals + 1) : "", glued];
      const pattern = options.opened !== true && /[*?[]/.test(field.literal);
      const inGit = new Set(options.git === true ? candidates.flatMap(gitPlaces) : []);
      const quoted = new Set(options.excluded === true ? [] : this.quotedPlaces(field.literal));
      const places = new Set([...inGit, ...candidates.flatMap(namedPlaces), ...quoted].filter((entry) => entry.length > 0));
      for (const candidate of places) {
        for (const absolute of await this.resolve(candidate, inGit.has(candidate))) {
          const matched = await protectedPathOf(absolute);
          if (matched === undefined) continue;
          if (options.mention !== undefined && !(candidates.includes(candidate) && (this.policy.protectedPaths?.includes(matched) ?? true))) {
            if (options.mention === "asks") this.report("unresolvable_path_shape", "a protected name in a command that lists names or searches for text");
            continue;
          }
          if (pattern && !quoted.has(candidate) && !(await lstat(absolute).then(() => true, () => false))) {
            if (options.excluded !== true) this.report("unresolvable_path_shape", "a quoted pattern under a protected path, which the program it is given may expand");
            continue;
          }
          this.hit = candidates.includes(candidate) ? { matched } : { matched, inWord: true };
          return;
        }
      }
      return;
    }
    const glob = fieldGlobSegments(field.field.pieces);
    if (glob === undefined) return;
    if (!glob.absolute && this.cwdUnknown) this.report("unresolvable_path_shape", "a relative path after a cd the guard cannot follow");
    for (const base of glob.absolute ? ["/"] : [...this.cwds]) {
      if (await this.checkGlob(base, glob.segments, protectedPathOf)) return;
      const absolute = glob.absolute ? glob.segments : [...literalSegments(base), ...glob.segments];
      const linked = procLinkPatterns(absolute, [...this.cwds]);
      if (linked === "overflow") this.report("unresolvable_path_shape", "a path through more /proc links than the guard follows");
      else for (const spelling of linked) if (await this.checkGlob("/", spelling, protectedPathOf)) return;
    }
  }

  /** Whether the glob, expanded from `base` or read as a pattern, names a protected path (then recorded as the hit). */
  private async checkGlob(base: string, segments: readonly GlobSegment[], protectedPathOf: (absolutePath: string) => Promise<string | undefined>): Promise<boolean> {
    const matches = await expandGlobOnDisk(base, segments, !this.globRelaxed, this.budget);
    if (matches === "overflow") this.report("unresolvable_path_shape", "a glob too large to expand in advance");
    else for (const match of matches) {
      for (const absolute of await this.physical(match)) {
        const matched = await protectedPathOf(absolute);
        if (matched !== undefined) { this.hit = { matched }; return true; }
      }
    }
    const pattern = normalizeGlobSegments(base, segments);
    const target = (this.policy.protectedTargets ?? []).find((entry) => patternCouldReference(pattern, entry.path, !this.globRelaxed));
    if (target !== undefined) { this.hit = { matched: target.matched }; return true; }
    return false;
  }

  /** The values `for x in WORD` gives `x`: the literal, or what bash's glob expands to. */
  async loopValues(field: ShellFieldInfo): Promise<string[] | undefined> {
    if (field.literal !== undefined) return [field.literal];
    const glob = field.unknown ? undefined : fieldGlobSegments(field.field.pieces);
    if (glob === undefined || field.field.pieces.some((piece) => piece.kind === "digits")) return undefined;
    const base = glob.absolute ? "/" : [...this.cwds][0]!;
    const matches = await expandGlobOnDisk(base, glob.segments, !this.globRelaxed, this.budget);
    if (matches === "overflow") return undefined;
    if (matches.length === 0) return [field.field.pieces.map((piece) => (piece.kind === "lit" ? piece.text : "")).join("")];
    return matches.map((match) => (glob.absolute ? match : match.slice(base.length + (base.endsWith(path.sep) ? 0 : 1))));
  }

  /** Every directory the line may be in at this point, or undefined after a `cd` the guard cannot follow. */
  possibleCwds(): readonly string[] | undefined {
    return this.cwdUnknown ? undefined : [...this.cwds];
  }

  /** After `cd DIR` / `pushd DIR`, later relative paths may resolve from DIR too. */
  async trackCd(fields: readonly ShellFieldInfo[], home: string | undefined, cdPathSet: boolean): Promise<void> {
    let i = fields[0]?.literal === "builtin" || fields[0]?.literal === "command" ? 1 : 0;
    const name = fields[i]?.literal;
    if (name !== "cd" && name !== "pushd") return;
    i += 1;
    while (fields[i]?.literal?.startsWith("-") === true && fields[i]!.literal !== "-") i += 1;
    const target = fields[i];
    if (target?.literal === "-") return; // a directory the set already holds
    const text = target === undefined ? home : target.literal;
    if (text === undefined || cdPathSet) this.cwdUnknown = true;
    if (text === undefined) return;
    for (const base of [...this.cwds]) for (const directory of await this.physical(path.isAbsolute(text) ? text : `${base}/${text}`)) await this.addCwd(directory);
  }

  /**
   * The paths quoted code in a word names. The sandbox's own scan reads the same ones from the line's first directory, so here
   * they count once the line may be in another one, when they are absolute, and in a container, whose words have no other scan.
   */
  private quotedPlaces(text: string): string[] {
    const elsewhere = this.policy.directoryOnHost !== undefined || this.cwds.size > this.startsIn;
    return codePathPieces(text).filter((piece) => elsewhere || path.isAbsolute(piece));
  }

  /** The folders above the directories the line may be in, up to the workspace. */
  private foldersAbove(): string[] {
    const root = this.policy.root;
    const out = new Set<string>();
    if (root !== undefined) for (let directory of this.cwds) {
      while (directory !== root && directory.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)) out.add(directory = path.dirname(directory));
    }
    return [...out];
  }

  /** Every absolute path a word can name (`above`: also from the {@link foldersAbove}): from each possible cwd, lexically, through symlinked `..` and through `/proc` links. */
  private async resolve(candidate: string, above = false): Promise<string[]> {
    if (!path.isAbsolute(candidate) && this.cwdUnknown) this.report("unresolvable_path_shape", "a relative path after a cd the guard cannot follow");
    const out = new Set<string>();
    for (const base of path.isAbsolute(candidate) ? ["/"] : [...this.cwds, ...(above ? this.foldersAbove() : [])]) {
      const spelling = path.isAbsolute(candidate) ? candidate : `${base}/${candidate}`;
      const linked = procLinkPaths(spelling, [...this.cwds]);
      if (linked === "overflow") this.report("unresolvable_path_shape", "a path through more /proc links than the guard follows");
      for (const each of [spelling, ...(linked === "overflow" ? [] : linked)]) for (const absolute of await this.physical(each)) out.add(absolute);
    }
    return [...out];
  }

  /**
   * Where an absolute, unnormalised spelling can lead: lexically and, when it has a `..`, as the kernel resolves it (`..`
   * leaves the REAL parent of a symlink) and as the sandbox's process does ({@link ShellPathPolicy.directoryOnHost}).
   */
  private async physical(spelling: string): Promise<string[]> {
    const out = new Set([path.resolve(spelling)]);
    if (!spelling.split(SEPARATOR).includes("..")) return [...out];
    out.add(await kernelPath(spelling));
    const onHost = await this.policy.directoryOnHost?.(spelling);
    if (onHost !== undefined) out.add(onHost);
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

/** The git commands that take a repository's address (`host:repo`) or a branch mapping (`a:b`), not `REV:FILE`. */
const GIT_REMOTE_COMMANDS = new Set(["clone", "remote", "fetch", "pull", "push", "ls-remote", "submodule", "send-pack", "fetch-pack"]);

/** Whether the words are a git command in which `REV:FILE` and `:/FILE` name files. */
export function readsGitObjects(words: readonly (string | undefined)[]): boolean {
  let at = words.findIndex((word) => word !== undefined && path.basename(word) === "git");
  if (at < 0) return false;
  do at += /^(?:-[Cc]|--(?:git-dir|work-tree|namespace))$/.test(words[at] ?? "") ? 2 : 1;
  while (words[at]?.startsWith("-") === true);
  return !GIT_REMOTE_COMMANDS.has(words[at] ?? "");
}

/** The files a word of such a command names: after a `:`, up to the next one, without pathspec magic (`:/`, `:(top)`). git skips what follows `:!` or `:(exclude)`. */
function gitPlaces(word: string): string[] {
  if (/^:(?:[!^]|\([^)]*exclude)/.test(word)) return [];
  const places = word.replace(/^:\([^)]*\)/, ":").split(":").slice(1);
  return places.map((place) => (word.startsWith(":") ? place.replace(/^\/+/, "") : place)).filter(couldBePath);
}

/** No file has a longer path or name. */
const couldBePath = (text: string): boolean => text.length > 0 && text.length <= 4_096 && !/[^/]{256}/.test(text);

/**
 * A word, and the paths a tool reads out of it: after an `@` (curl's `@FILE`), in a `file:` address, and before the `:/` of a
 * volume mapping (`FILE:/in/container`). What follows another `:` is on another machine (`host:FILE`), a field or a list.
 */
function namedPlaces(word: string): string[] {
  const out = [word];
  const add = (place: string | undefined): void => { if (place !== undefined && couldBePath(place)) out.push(place); };
  const at = word.indexOf("@");
  if (at >= 0) { add(word.slice(at + 1)); add(word.slice(word.lastIndexOf("@") + 1)); }
  add(/(?:^|[=@])fileb?:(?:\/\/)?(.+)/su.exec(word)?.[1]);
  const mapped = word.indexOf(":/");
  if (mapped > 0) add(word.slice(0, mapped));
  return out;
}

/** Where a command's text breaks into words, for the sandbox's own scan of it. */
export const WORD_BREAK = /[\s;&|<>(){}\[\]]+/g;

/**
 * The paths in a word that holds code, such as `'.env','utf8'`: between quotes or backticks, as the value of a comma-separated
 * `key=value` list (`type=bind,source=.ssh`), and where {@link namedPlaces} says. A bare `.git` is not one of them, because
 * lists of folders to skip name it (`['.git','node_modules']`); a path inside it is. `git`: see {@link readsGitObjects}.
 */
export function quotedPathPieces(word: string, git: boolean): string[] {
  return word.split(/(?:\\*["'`])+/)
    .flatMap((part) => (part.includes(",") ? [...part.matchAll(/(?:^|,)\w[\w-]*=([^,]*)/g)].map((match) => match[1]!) : [part]))
    .flatMap((part) => [...namedPlaces(part), ...(git ? gitPlaces(part) : [])])
    .map((place) => (place.indexOf("=") > 0 ? place.slice(place.indexOf("=") + 1) : place))
    .filter((place) => place !== "" && place !== "." && place !== ".." && place !== ".git");
}

/** {@link quotedPathPieces} of a whole text, for the words that hold a quote, a backtick or a comma. */
function codePathPieces(text: string): string[] {
  if (!/["'`,]/.test(text)) return [];
  const git = readsGitObjects(text.split(/[\s"'`,()[\]{}]+/));
  return text.split(WORD_BREAK).filter((word) => /["'`,]/.test(word)).flatMap((word) => quotedPathPieces(word, git)).filter((piece) => !/^-|[*?$]/.test(piece));
}

const SEPARATOR = path.sep === "/" ? "/" : /[\\/]/;

/** Resolve an absolute spelling the way the kernel does: `..` leaves the REAL parent of a symlink. */
async function kernelPath(spelling: string): Promise<string> {
  const { root } = path.parse(spelling);
  let current = root;
  for (const segment of spelling.slice(root.length).split(SEPARATOR)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") current = path.dirname(await realpath(current).catch(() => current));
    else current = path.join(current, segment);
  }
  return current;
}
