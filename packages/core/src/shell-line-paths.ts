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
 *   `--file=.env`, `-f.env`; so does one after `@` or `:`, and the source of a volume mapping.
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
  readonly protectedPathOf?: (absolutePath: string) => Promise<string | undefined>;
  readonly protectedTargets?: readonly { readonly path: string; readonly matched: string }[];
  readonly signal?: AbortSignal;
  /** See {@link GlobBudget.directoryOnHost}: a Docker run lists its workspace, and reads each `..`, through the links the container follows. */
  readonly directoryOnHost?: (directory: string) => Promise<string | undefined>;
}

type Report = (factor: SandboxCommandUnresolved["factor"], detail: string) => void;

export class ShellPathTracker {
  private readonly cwds = new Set<string>();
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
      const equals = field.literal.indexOf("=");
      const glued = /^-[^-]/.test(field.literal) ? field.literal.slice(2) : "";
      const candidates = [field.literal.startsWith("-") ? "" : field.literal, equals > 0 ? field.literal.slice(equals + 1) : "", glued];
      const pattern = options.opened !== true && /[*?[]/.test(field.literal);
      for (const candidate of new Set(candidates.flatMap(namedPlaces).filter((entry) => entry.length > 0))) {
        for (const absolute of await this.resolve(candidate)) {
          const matched = await protectedPathOf(absolute);
          if (matched === undefined) continue;
          if (pattern && !(await lstat(absolute).then(() => true, () => false))) {
            if (options.excluded !== true) this.report("unresolvable_path_shape", "a quoted pattern under a protected path, which the program it is given may expand");
            continue;
          }
          this.hit = { matched, inWord: !candidates.includes(candidate) };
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

  /** Every absolute path a word can name: from each possible cwd, lexically, through symlinked `..` and through `/proc` links. */
  private async resolve(candidate: string): Promise<string[]> {
    if (!path.isAbsolute(candidate) && this.cwdUnknown) this.report("unresolvable_path_shape", "a relative path after a cd the guard cannot follow");
    const out = new Set<string>();
    for (const base of path.isAbsolute(candidate) ? ["/"] : [...this.cwds]) {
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

/**
 * A word, and the paths a tool reads out of it: after an `@` (curl's `@FILE`) or a `:` (git's `HEAD:FILE`, `file:///FILE`), and
 * before the `:/` of a volume mapping (`FILE:/in/container`). What follows `user@host:` is on another machine,
 * and git skips what follows `:!` or `:(exclude)`.
 */
export function namedPlaces(word: string): string[] {
  const out = [word];
  if (!/^(?:[^@/\s]+@[^@:{/\s]+:|:[!^]|:\([^)]*exclude)/.test(word))
    for (const { index } of word.matchAll(/[@:]/g)) out.push(word.slice(index + 1));
  const mapped = word.indexOf(":/");
  if (mapped > 0) out.push(word.slice(0, mapped));
  return out.filter((place) => place === word || (place.length <= 4_096 && !/[^/]{256}/.test(place))); // no file has a longer path or name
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
