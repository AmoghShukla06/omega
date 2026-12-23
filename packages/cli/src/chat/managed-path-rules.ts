/**
 * What a managed `path:` rule covers: a literal path argument of a tool call, or a path a command line
 * names. The line itself is read by core's shell-line guard, the reader the sandbox checks its own
 * protected paths with: quoting, variables, globs, `cd` and `-C`, wrappers, `sh -c`. Only what a deny
 * needs on top is here: the paths a program finds INSIDE a word it is given (`-v SRC:DST`, `xargs`
 * unquoting its input, a `file:` URL, JSON). Kept apart from `managed-settings.ts`, which must not load core.
 */
import { lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardShellCommand } from "@omega/core";
import { regExpTest } from "../own-fields.js";
import { isRegexpWildcard } from "./quoted-wildcard.js";
import {
  pathArgumentTargets,
  pathGlobMatcher,
  physicalPath,
  resolvePathArgument,
} from "./tool-argument-validators.js";

/** A `path:` deny or ask rule, compiled once per evaluated call. */
export interface ManagedPathRule {
  /** The rule as the settings write it. */
  readonly rule: string;
  /** Whether the rule covers this path, already resolved through symlinks. */
  covers(resolved: string): boolean;
  /** The directory (or file) the rule protects, when its place is known without a wildcard. */
  readonly base?: string;
}

export interface ManagedPathOptions {
  readonly workspaceRoot: string;
  readonly platform?: NodeJS.Platform;
}

/** The rule that covers a call; `unread`: because part of the call cannot be read in advance. */
export interface ManagedPathHit {
  readonly rule: string;
  readonly unread?: string;
}

/** The kernel takes no longer path. */
const MAX_PATH = 4_096;
/** Quoted scripts read again as lines of their own, for one command line. */
const MAX_SCRIPTS = 256;
const MAX_SCRIPT_DEPTH = 4;
const MAX_DIRECTORIES = 16;
/** What ends a word of an unquoted line. */
const BREAKS = /[\s;&|<>()]+/u;

/**
 * Compile a `path:` rule for a deny or an ask. It covers any path the glob matches with `*` crossing `/`
 * (so `*.pem` covers `keys/a.pem` and `build/secrets/*` covers `build/secrets/sub/key`), anything under
 * such a path, and the directory the glob protects. The glob resolves against the workspace and through
 * symlinks. Not a filesystem sandbox: a program that finds the file itself (`grep -r token` with no path)
 * is the sandbox's to stop.
 */
export function compileManagedPathRule(rule: string, options: ManagedPathOptions): ManagedPathRule {
  const glob = expandHome(rule.trim().slice("path:".length).trim());
  const platform = options.platform ?? process.platform;
  const wide = glob.replace(/\*+/gu, "**").replace(/\/+$/u, "");
  const matchers = [pathGlobMatcher(wide, options), pathGlobMatcher(`${wide}/**`, options)];
  const directory = protectedDirectory(platform === "win32" ? glob.replaceAll("\\", "/") : glob);
  const literal = directory?.includes("*") === true ? undefined : directory;
  const base = literal === undefined ? undefined : resolvePathArgument(literal, options);
  if (directory !== undefined && base === undefined)
    matchers.push(pathGlobMatcher(directory.replace(/\*+/gu, "**"), options));
  const fold = (text: string): string =>
    platform === "win32" || platform === "darwin" ? text.toLowerCase() : text;
  return {
    rule,
    covers: (resolved) =>
      matchers.some((matches) => matches(resolved)) ||
      (base !== undefined && fold(resolved) === fold(base)),
    ...(base === undefined ? {} : { base }),
  };
}

/**
 * What a glob protects as a whole. A last segment with a wildcard stands for the entries of a directory, so
 * it is that directory: `build/secrets` for `build/secrets/*` and `build/secrets/**`, `**\/secrets` for
 * `**\/secrets/**`, `~/.ssh` for `~/.ssh/id_*`. A last segment that is a plain name is protected by the glob
 * itself, wherever it lies, and the directories above it are not (`build/**\/token.txt`). A glob without a
 * wildcard protects what it names.
 */
function protectedDirectory(glob: string): string | undefined {
  if (!glob.includes("*")) return glob;
  const segments = glob.replace(/\/+$/u, "").split("/");
  if (segments.pop()?.includes("*") !== true) return undefined;
  while (regExpTest(/^\*+$/u, segments.at(-1) ?? "")) segments.pop();
  const directory = segments.join("/");
  return directory === "" ? undefined : directory;
}
/** The first rule that covers one of these places; an unknown place is covered by every rule. */
export function managedPathHit(
  rules: readonly ManagedPathRule[],
  places: readonly (readonly string[] | undefined)[],
  options: ManagedPathOptions,
): ManagedPathHit | undefined {
  for (const at of places) {
    if (at === undefined && rules[0] !== undefined)
      return { rule: rules[0].rule, unread: "a path that is known only when the call runs" };
    for (const place of at ?? []) {
      const resolved = resolvePathArgument(place, options);
      const rule = rules.find((each) => each.covers(resolved));
      if (rule !== undefined) return { rule: rule.rule };
    }
  }
  return undefined;
}

/**
 * The first rule that covers a path beside other text in one of the call's one-word strings
 * (`--file=a/b`, `x,a/b`, `HEAD:a/b`). A string longer than any path is read only as a whole, by the caller.
 */
export function managedMentionHit(
  rules: readonly ManagedPathRule[],
  mentions: readonly string[],
  starts: readonly string[] | undefined,
  options: ManagedPathOptions,
): ManagedPathHit | undefined {
  if (starts === undefined || rules.length === 0) return undefined;
  const words = new WordPaths(rules, options);
  for (const mention of new Set(mentions)) {
    if (mention.length > MAX_PATH) continue;
    for (const value of words.read(mention, starts, true)) {
      const places = placesFrom(starts, value);
      const hit = places === undefined ? undefined : managedPathHit(rules, [places], options);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

export interface ManagedCommandLine {
  readonly line: string;
  /** The standard input the call gives the command. */
  readonly stdin?: string;
  /** Where the command starts, by spelling and through symlinks; undefined when that is unknown. */
  readonly starts: readonly string[] | undefined;
}

/**
 * The first rule that covers a path the line names, or that must cover it because the line cannot be
 * read in advance (a variable the environment decides, `$(…)`, a relative path after a `cd` nobody can
 * follow). A quoted word of several words is also read as a line of its own (`script -c 'cd x && cat y'`);
 * it may as well be prose, so only a path found in it counts.
 */
export async function managedLineHit(
  rules: readonly ManagedPathRule[],
  command: ManagedCommandLine,
  options: ManagedPathOptions,
): Promise<ManagedPathHit | undefined> {
  const first = rules[0];
  if (first === undefined) return undefined;
  if (command.starts === undefined)
    return { rule: first.rule, unread: "a working directory that is known only when it runs" };
  const words = new WordPaths(rules, options);
  const read = async (line: string, cwd: string, stdin?: string) => {
    let unread: string | undefined;
    const verdict = await guardShellCommand(["bash", "-c", line], {
      root: options.workspaceRoot,
      cwd,
      // Only what every sandboxed command is given as it is here; any other variable is unknown.
      env: { HOME: os.homedir(), PATH: process.env.PATH },
      denylist: [],
      deniedProgram: () => false,
      protectedPathOf: async (place) => {
        // A link under `/proc` names the process that reads it, so where it leads is not known here.
        if (physicalPath(path.parse(place).root, place) !== undefined)
          return managedPathHit(rules, [[place]], options)?.rule;
        unread = "a path that is known only when the command runs";
        return first.rule;
      },
      protectedTargets: words.targets,
      pathsInWord: (word, directories, input) => words.read(word, directories, input),
      ...(stdin === undefined ? {} : { stdin }),
    });
    if (verdict.protectedPath !== undefined) {
      const { matched } = verdict.protectedPath;
      const known = rules.some((each) => each.rule === matched);
      return known && unread === undefined
        ? { hit: { rule: matched } }
        : {
            hit: {
              rule: known ? matched : first.rule,
              unread: unread ?? "more paths than can be checked",
            },
          };
    }
    // The verdict lists a bounded number of reasons, so a full list may leave a path out.
    const unknown = verdict.unresolved.find((each) => each.factor === "unresolvable_path_shape");
    if (unknown !== undefined) return { unread: unknown.detail };
    return verdict.unresolved.length >= 8 ? { unread: "a command built when it runs" } : {};
  };
  for (const cwd of command.starts) {
    const { hit, unread } = await read(command.line, cwd, command.stdin);
    if (hit !== undefined) return hit;
    if (unread !== undefined) return { rule: first.rule, unread };
  }
  // Commands of one line run side by side, so a word counts from a directory a later `cd` names too.
  for (const cwd of words
    .reached()
    .filter((each) => !command.starts?.includes(each))
    .slice(0, MAX_DIRECTORIES)) {
    const { hit } = await read(command.line, cwd, command.stdin);
    if (hit !== undefined) return hit;
  }
  for (let depth = 0, count = 0; depth < MAX_SCRIPT_DEPTH; depth += 1) {
    const scripts = words.takeScripts();
    if (scripts.length === 0) return undefined;
    for (const { text, directories } of scripts) {
      for (const cwd of directories) {
        count += 1;
        if (count > MAX_SCRIPTS)
          return { rule: first.rule, unread: "more quoted commands than can be checked" };
        const { hit } = await read(text, cwd);
        if (hit !== undefined) return hit;
      }
    }
  }
  return undefined;
}

/**
 * The words a one-command line gives its program, each with where it resolves; undefined for a word that
 * is no plain path. An allow must cover every one of them. A plain flag is not among them.
 */
export async function managedLineOperands(
  command: ManagedCommandLine,
  options: ManagedPathOptions,
): Promise<readonly (readonly string[] | undefined)[]> {
  let words: readonly (string | undefined)[] | undefined;
  await guardShellCommand(["bash", "-c", command.line], {
    root: options.workspaceRoot,
    cwd: command.starts?.[0] ?? options.workspaceRoot,
    env: { HOME: os.homedir(), PATH: process.env.PATH },
    denylist: [],
    deniedProgram: () => false,
    onProgram: (program) => {
      words ??= program;
    },
  });
  if (words === undefined) return [undefined];
  return words.slice(1).flatMap((word) => {
    if (word === undefined) return [undefined];
    if (regExpTest(PLAIN_FLAG, word)) return [];
    // An option's own value, or text a program may split again, is not one path.
    if (word === "" || regExpTest(NO_PLAIN_PATH, word)) return [undefined];
    return [word, ...fileUrlPaths(word)].map((value) =>
      placesFrom(command.starts, expandHome(value)),
    );
  });
}

const PLAIN_FLAG = /^--?[A-Za-z0-9][\w-]*$/u;
const NO_PLAIN_PATH = /^-|[\s;&|<>()"'\\*?[{$`]/u;

/**
 * Where `value` may resolve from each directory, by spelling and as the kernel walks it (`link/../x` is
 * beside the link's target); undefined when any is unknown.
 */
export function placesFrom(
  directories: readonly string[] | undefined,
  value: string,
): string[] | undefined {
  const found = new Set<string>();
  for (const directory of directories ?? []) {
    const targets = pathArgumentTargets(directory, value);
    if (targets === undefined) return undefined;
    for (const target of targets) found.add(target);
  }
  return directories === undefined ? undefined : [...found];
}

/** The paths a program may find inside a word it is given, and the scripts quoted in a line. */
class WordPaths {
  /** What the guard compares a glob with. */
  readonly targets: readonly { readonly path: string; readonly matched: string }[];
  private readonly entries = new Map<string, boolean>();
  private readonly directories = new Map<string, string>();
  private readonly seen = new Set<string>();
  private readonly met = new Set<string>();
  private parents: Set<string> | undefined;
  private scripts: { readonly text: string; readonly directories: readonly string[] }[] = [];

  constructor(
    private readonly rules: readonly ManagedPathRule[],
    private readonly options: ManagedPathOptions,
  ) {
    this.targets = rules.flatMap(({ base, rule }) =>
      base === undefined ? [] : [{ path: base, matched: rule }],
    );
  }

  /** The quoted scripts met since the last call. */
  takeScripts(): { readonly text: string; readonly directories: readonly string[] }[] {
    const found = this.scripts;
    this.scripts = [];
    return found;
  }

  /** The directories the line may have been in so far. */
  reached(): readonly string[] {
    return [...this.met];
  }

  /** The paths in `word` that may matter to a rule; the guard resolves each and checks it. */
  read(word: string, directories: readonly string[], input: boolean): readonly string[] {
    if (!input && regExpTest(BREAKS, word) && !this.seen.has(word)) {
      this.seen.add(word);
      // A `*` on its own is a bullet, a column list or a schedule before it is a glob, and a `.*` between
      // the words of a search or a message is a regular expression.
      const text = word
        .replace(/(?<!\S)\*(?:\/\d+)?(?!\S)/gu, (match) => "_".repeat(match.length))
        .replace(/(?<![\w./*?~$-])\.\*(?![\w.*?-])/gu, (match, at: number) =>
          isRegexpWildcard(word, at, directories) ? "_" : match,
        );
      this.scripts.push({ text, directories });
    }
    for (const directory of directories) this.met.add(directory);
    const found = new Set<string>();
    for (const value of pathsInText(word)) this.consider(expandHome(value), directories, found);
    const tops = repositoryPaths(word);
    if (tops.length > 0)
      for (const root of this.tops(directories))
        for (const value of tops)
          for (const place of [
            path.join(root, value),
            ...this.asPattern(root, value),
            ...this.withInput(root, value),
          ])
            if (this.covered(place)) found.add(place);
    return [...found];
  }

  /** Every directory that may be the top of the repository a program runs in. */
  private tops(directories: readonly string[]): ReadonlySet<string> {
    const tops = new Set<string>();
    for (const directory of [...directories, this.options.workspaceRoot])
      for (let at = this.real(directory); !tops.has(at); at = path.dirname(at)) tops.add(at);
    return tops;
  }

  private consider(value: string, directories: readonly string[], found: Set<string>): void {
    if (value.length === 0 || value.length > MAX_PATH || value.includes("\0")) return;
    for (const directory of path.isAbsolute(value) ? [path.parse(value).root] : directories) {
      if (this.leadsSomewhere(directory, value)) found.add(value);
      else if (this.covered(path.join(this.real(directory), value))) found.add(value);
      for (const place of this.throughMissing(directory, value)) found.add(place);
      for (const place of this.asPattern(directory, value)) found.add(place);
      for (const place of this.withInput(directory, value)) found.add(place);
    }
  }

  /** Whether the disk can say more than the spelling: the first name exists, so it may be a symlink. */
  private leadsSomewhere(directory: string, value: string): boolean {
    const first = value.split(SEPARATOR).find((part) => part !== "" && part !== ".");
    if (first === undefined || first === "..") return true;
    const entry = path.join(directory, first);
    let exists = this.entries.get(entry);
    if (exists === undefined) {
      exists = first.length <= 255 && lstatSync(entry, { throwIfNoEntry: false }) !== undefined;
      this.entries.set(entry, exists);
    }
    return exists;
  }

  /**
   * A `..` after a name that is not there yet: the line may create it as a link to anywhere
   * (`ln -s a x && cat x/../b`), so what follows the last `..` is read from every directory above a
   * protected one. Text that only looks like a path (`s/\.\.\/a/..\/b/`) names nothing there.
   */
  private throughMissing(directory: string, value: string): string[] {
    const parts = value.split(SEPARATOR);
    const last = parts.lastIndexOf("..");
    if (last < 1 || last === parts.length - 1 || physicalPath(directory, value) !== undefined)
      return [];
    const rest = parts.slice(last + 1).join("/");
    return [...this.above()]
      .map((at) => path.join(at, rest))
      .filter((place) => this.covered(place));
  }

  /** `build/{}` or `{}/token.txt`, which `xargs -I{}` and `find -exec` fill in with any directory. */
  private withInput(directory: string, value: string): string[] {
    const at = value.indexOf("{}");
    if (at < 0 || value === "{}") return [];
    const rest = value.slice(at + 2);
    const before = at === 0 ? "" : path.join(this.real(directory), value.slice(0, at));
    const filled = [...this.above(), ...(rest === "" ? this.targets.map((each) => each.path) : [])];
    return filled
      .filter((place) => place.startsWith(before))
      .map((place) => `${place}${rest}`)
      .filter((place) => this.covered(place));
  }

  /** Every directory above a protected one, and the workspace. */
  private above(): ReadonlySet<string> {
    if (this.parents === undefined) {
      this.parents = new Set([this.real(this.options.workspaceRoot)]);
      for (const { base } of this.rules)
        for (let at = base; at !== undefined && at !== path.dirname(at); at = path.dirname(at))
          this.parents.add(path.dirname(at));
    }
    return this.parents;
  }

  /**
   * A pattern the program itself expands, as curl does (`{a,b}`, `[a-z]`): the protected path it can
   * name. A segment that is only a wildcard says nothing by itself (`*\/5 * * * *`, `s/ .*\//`).
   */
  private asPattern(directory: string, value: string): string[] {
    if (!/[*?[{]/u.test(value) || !value.includes("/")) return [];
    const parts = path.join(this.real(directory), value).split(SEPARATOR).filter(Boolean);
    return this.targets
      .map((target) => target.path)
      .filter((target) => {
        const names = target.split(SEPARATOR).filter(Boolean);
        return (
          parts.length >= names.length &&
          names.every((name, at) => segmentMayName(parts[at]!, name))
        );
      });
  }

  private covered(place: string): boolean {
    return this.rules.some((rule) => rule.covers(place));
  }

  private real(directory: string): string {
    let real = this.directories.get(directory);
    if (real === undefined) {
      real = resolvePathArgument(directory, this.options);
      this.directories.set(directory, real);
    }
    return real;
  }
}

const SEPARATOR = path.sep === "/" ? "/" : /[\\/]/u;

/** Whether one segment of a program's own pattern may stand for `name`: `*`, `?`, `[…]` and `{a,b}`. */
function segmentMayName(segment: string, name: string): boolean {
  if (segment === name) return true;
  if (!/[*?[{]/u.test(segment) || /^\.?[*?]+$/u.test(segment)) return false;
  // Too many wildcards to try: it may name anything.
  if ((segment.match(/[*?[{]/gu)?.length ?? 0) > 8) return true;
  const source = segment
    .split(/(\*+|\?|\[[^\]]*\]|\{[^}]*\})/u)
    .map((part, at) => {
      if (at % 2 === 0) return literalSource(part);
      if (part.startsWith("{"))
        return `(?:${part.slice(1, -1).split(",").map(literalSource).join("|")})`;
      return part === "?" ? "." : ".*";
    })
    .join("");
  return new RegExp(`^${source}$`, "iu").test(name);
}

function literalSource(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\*]/gu, "\\$&");
}

/** Whatever is not part of a plain name. */
const NOT_A_NAME = /[^\p{L}\p{N}_./~ -]+/u;
/** The marks a value may stand between inside a word, all together, and each one that a name may also hold. */
const MARKS: readonly RegExp[] = [
  /["'{},]|\\./su,
  /["'{}[\],:=@]|\\./su,
  /[{}[\],]|\\[0-7abfnrtv]/u,
  /[{}[\],:=@]|\\[0-7abfnrtv]/u,
  /["'`]/u,
  /:/u,
  /[=]/u,
  /,/u,
  /@/u,
];

/**
 * Every text inside a word that a program may take for a path: the word itself; what stands between
 * its marks (`SRC:DST`, `{"p":"a/b"}`, `url="a/b"\n`, `x#a/b#y`), after `=`, `:`, `@` or `,`, or anywhere in a
 * short-option group (`-ff`, `-0af`); each again without the quotes and backslashes a second reader such
 * as `xargs` drops; and the paths of a `file:` URL.
 */
function pathsInText(text: string): Set<string> {
  const found = new Set<string>();
  const add = (value: string): void => {
    if (value.length === 0 || found.has(value)) return;
    found.add(value);
    if (value.length <= 3 * MAX_PATH && /file:/iu.test(value))
      for (const at of fileUrlPaths(value)) found.add(at);
  };
  const unquoted = (value: string): string => value.replace(/["'\\]/gu, "");
  const tokens = text.split(BREAKS);
  for (const token of tokens.length > 1 ? new Set([text, ...tokens]) : [text]) {
    for (const reading of [token, unquoted(token)]) {
      add(reading);
      attachedValues(reading).forEach(add);
    }
    for (const parts of [
      unquoted(token).split(NOT_A_NAME),
      ...MARKS.map((mark) => token.split(mark)),
    ]) {
      if (parts.length === 1) continue;
      for (const part of parts) {
        for (const reading of [part, unquoted(part)]) {
          add(reading);
          if (reading.startsWith("-")) attachedValues(reading).forEach(add);
        }
      }
    }
  }
  return found;
}

/**
 * The paths in a text that git reads from the top of the repository, wherever it runs: what follows a
 * revision (`HEAD:a/b`, `:0:a/b`), and a pathspec that starts at the top (`:/a/b`, `:(top)a/b`).
 */
function repositoryPaths(text: string): string[] {
  const found = new Set<string>();
  if (!text.includes(":")) return [];
  for (const token of new Set([text, ...text.split(/\s+/u)])) {
    const word = token.slice(-MAX_PATH).replace(/["'\\]/gu, "");
    const top = /(?:^|[=,])(?::\/+|:\((?:[^)]*,)?top(?:,[^)]*)?\)\/*)(.+)$/su.exec(word)?.[1];
    for (const value of [
      top,
      word.slice(word.indexOf(":") + 1),
      word.slice(word.lastIndexOf(":") + 1),
    ])
      if (value !== undefined && value !== "" && !value.startsWith("/")) found.add(value);
  }
  return [...found];
}

/** Every value attached inside a word: after `=`, `:`, `@` or `,`, from `file:`, after a `sed` letter, or in a short-option group. */
function attachedValues(word: string): string[] {
  // A longer value is no path, so only the end of a long word can hold one.
  const end = word.slice(-MAX_PATH);
  const values = [...end.matchAll(/[=:@,]|(?=file:)/giu)].map((match) =>
    end.slice(match.index + match[0].length),
  );
  // `sed` takes a file after its own `r` or `w`: `r build/x`, `1rbuild/x`, `/a/wbuild/x`.
  for (const match of end.matchAll(/(?<=^|[\d$/;{}!])[rRwW]/gu))
    values.push(end.slice(match.index + 1));
  // A short option's value may follow any letter of its group: `-abuild/x`, `-0abuild/x`, `-rtdir`.
  if (/^-[A-Za-z0-9]/u.test(word))
    for (let at = 2; at < word.length && at < 256 && /[A-Za-z0-9]/u.test(word[at - 1]!); at += 1)
      values.push(word.slice(at));
  return values;
}

export function expandHome(value: string): string {
  return value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value;
}

/**
 * What a reader peels off before a `file:` URL: Unicode spaces (Python strips U+0085, which `\s` leaves
 * out), an opening `<` or quote, and `URL:` or an outer scheme (`view-source:`, `git+`).
 */
export const FILE_URL_LEAD =
  /^(?:[\s\u0085<"']|url:(?=\s)|[a-z][a-z0-9.-]*[:+](?!\s))*?(?=file:)/iu;

/**
 * An argument as a URL parser reads it: C0 controls and spaces trimmed from both ends, then every
 * tab, carriage return and line feed dropped, so ` file:…`, `fi\tle:…` and `.\t.` read as it does.
 */
export function urlInput(text: string): string {
  // The lookbehind tries each run of spaces once, so a long run inside a file's text costs no time.
  return text
    .replace(/^[\u0000-\u0020]+|(?<![\u0000-\u0020])[\u0000-\u0020]+$/gu, "")
    .replace(/[\t\n\r]/gu, "");
}

/**
 * Every path a reader may take from a `file:` URL; none for any other text. A deny covers any of them,
 * an allow must cover them all, because readers disagree on three things:
 * - the authority: `file://build/x` is `build/x` in the workspace to a reader that cuts `file://` off,
 *   and `/x` to one that takes the host for this machine, as `127.0.0.1` or its own name is;
 * - dot segments: the URL parser drops `..` and `%2E%2E` by spelling, a reader of the raw path leaves
 *   them for the kernel to walk (`link/../x`);
 * - the query: part of the name to a reader that cuts off only the last fragment, as Python's does.
 */
export function fileUrlPaths(text: string): string[] {
  const input = urlInput(text);
  const lead = FILE_URL_LEAD.exec(input)?.[0];
  if (lead === undefined) return [];
  const tail = /[<"']/u.test(lead)
    ? /(?<![\s\u0085>"'])[\s\u0085>"']+$/u
    : /(?<![\s\u0085])[\s\u0085]+$/u;
  const url = input.slice(lead.length).replace(tail, "");
  const rest = url.slice("file:".length);
  const authority = /^\/\/[^/?#]*/u.exec(rest)?.[0] ?? "";
  const readings = [rest.replace(/[?#].*$/su, ""), rest.replace(/#[^#]*$/u, "")].flatMap(
    (spelled) => [spelled.slice(authority.length), spelled.replace(/^\/\//u, "")],
  );
  if (URL.canParse(url)) {
    const { host, pathname } = new URL(url);
    readings.push(pathname, `${host}${pathname}`);
  }
  const paths = readings.map((reading) => {
    const decoded = decodeEscapes(reading);
    const drive = process.platform === "win32" && /^\/[A-Za-z]:(?:[\\/]|$)/u.test(decoded);
    return drive ? decoded.slice(1) : decoded;
  });
  return [...new Set(paths)].filter((reading) => reading.length > 0);
}

/** Decode every run of valid escapes, as a lenient decoder does: one bad `%` keeps only itself. */
function decodeEscapes(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/gu, (run) =>
    Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"),
  );
}
