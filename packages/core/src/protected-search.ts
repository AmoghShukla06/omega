/**
 * protected-search.ts — keeps the search tools (`grep`, `find_files`) inside the rules file reads follow.
 *
 * The rules are the sandbox's own: `Sandbox.searchProtection` answers from the policy `file_read` is checked against, and
 * nothing here lists a protected name. Two layers apply it. The search arguments leave the protected paths out, so they
 * are not walked and cannot use up the line cap. Every result is then checked again by its resolved path, whatever the
 * engine printed, and a result whose file cannot be told is dropped.
 */
import type { SandboxSearchProtection } from "./types.js";

/** `text` as a glob that matches only itself, for ripgrep and for `find -path`. Every ASCII character is escaped, so the sandbox's command check does not read the exclusion as a use of the path it excludes. */
function literalGlob(text: string): string {
  return text.replace(/[\x21-\x2e\x30-\x7e]/gu, "\\$&");
}

/** ripgrep globs for the protected paths. A bare name matches at any depth. ripgrep anchors a leading `/` at its working directory, so no path is given when that is not the sandbox root; the result check still applies. */
export function protectedRipgrepGlobs(protection: SandboxSearchProtection, cwd: string): string[] {
  const names = (protection.excludedNames ?? []).map((name) => `!${literalGlob(name)}`);
  if (cwd !== ".") return names;
  return [...names, ...protection.excluded.map((entry) => `!/${literalGlob(entry.fromRoot)}`)];
}

/** `grep -r` options that leave out the protected names in the folders `find` hands over whole. */
export function protectedGrepOptions(protection: SandboxSearchProtection): string[] {
  return (protection.excludedNames ?? []).flatMap((name) => [
    `--exclude=${literalGlob(name)}`,
    `--exclude-dir=${literalGlob(name)}`,
  ]);
}

/** `find` tests that match the protected paths below `target`, each after an `-o`. */
export function protectedFindTests(protection: SandboxSearchProtection, target: string): string[] {
  const root = literalGlob(target);
  return [
    ...protection.excluded.flatMap((entry) => [
      "-o",
      "-path",
      `${root}/${literalGlob(entry.fromSearch)}`,
    ]),
    // The path searched may itself have such a name, when the user allowed reads of it.
    ...(protection.excludedNames ?? []).flatMap((name) => [
      ...["-o", "-name", literalGlob(name)],
      ...["!", "-path", root],
    ]),
  ];
}

/**
 * The `find` tests that list what `grep -r` may read below `target`. Only a folder that holds a protected path is walked;
 * everything else is handed over whole, so the tree is not walked twice. Links are left out, as `grep -r` leaves them.
 */
export function unprotectedFindTests(
  protection: SandboxSearchProtection,
  target: string,
): string[] {
  const holders = new Set([literalGlob(target)]);
  for (const { fromSearch } of protection.excluded) {
    const parts = fromSearch.split("/");
    for (let depth = 1; depth < parts.length; depth += 1)
      holders.add(`${literalGlob(target)}/${literalGlob(parts.slice(0, depth).join("/"))}`);
  }
  const walked = [...holders].flatMap((holder) => ["-o", "-path", holder]).slice(1);
  return [
    "(",
    "-name",
    "",
    ...protectedFindTests(protection, target),
    ")",
    "-prune",
    "-o",
    "(",
    ...walked,
    ")",
    "-type",
    "d",
    "-o",
    "(",
    "-type",
    "f",
    "-o",
    "-type",
    "d",
    ")",
    "-prune",
  ];
}

/** Where `find` starts: no trailing slash, and never read as an option. */
export function findStart(searchPath: string): string {
  const target = searchPath.replace(/\/+$/u, "") || ".";
  return target.startsWith("-") ? `./${target}` : target;
}

/** A search path as the sandbox resolves it: relative to the root, while the search itself runs in `cwd`. */
export function searchPathFromRoot(cwd: string, searchPath: string): string {
  return cwd === "." || searchPath.startsWith("/")
    ? searchPath
    : `${cwd.replace(/\/+$/u, "")}/${searchPath}`;
}

/** Protected paths a search left out, by name: the ones below the search path, and any a result was dropped for. */
export class ProtectedPathsSkipped {
  private readonly names: Set<string>;
  private readonly answers = new Map<string, Promise<boolean>>();
  constructor(
    private readonly protection: SandboxSearchProtection,
    private readonly cwd: string,
  ) {
    this.names = new Set(protection.excluded.map((entry) => entry.name));
  }

  /** Whether a read of `path`, as the search printed it, is allowed. A refused one is recorded by its protected name. */
  allows(path: string): Promise<boolean> {
    let answer = this.answers.get(path);
    if (answer === undefined) this.answers.set(path, (answer = this.check(path)));
    return answer;
  }

  private async check(path: string): Promise<boolean> {
    const name = await this.protection.protectedPathOf(searchPathFromRoot(this.cwd, path));
    if (name !== undefined) this.names.add(name);
    return name === undefined;
  }

  field(): { protectedPathsSkipped?: string[] } {
    return this.names.size > 0 ? { protectedPathsSkipped: [...this.names].sort() } : {};
  }
}

/** How many paths are resolved at once: enough to keep a full result list fast, few enough not to hold many files open. */
const CHECKED_TOGETHER = 64;

/** The first `cap` of `paths` that `allows` lets through. */
export async function firstAllowed(
  paths: readonly string[],
  cap: number,
  allows: (path: string) => Promise<boolean>,
): Promise<string[]> {
  const kept: string[] = [];
  for (let at = 0; at < paths.length && kept.length < cap; at += CHECKED_TOGETHER) {
    const batch = paths.slice(at, at + CHECKED_TOGETHER);
    const allowed = await Promise.all(batch.map((path) => allows(path)));
    kept.push(...batch.filter((_, index) => allowed[index]));
  }
  return kept.slice(0, cap);
}

/**
 * How the engine gets the path to search, its last argument. A protected path the user allowed reads of is handed over on
 * stdin: the sandbox has just answered that it may be read, and its command check refuses any command that names it.
 */
export function searchPathArgument(
  protection: SandboxSearchProtection | undefined,
  searchPath: string,
): {
  readonly read: string;
  readonly without: (args: readonly string[]) => readonly string[];
  readonly input: { readonly stdin?: string };
} {
  if (protection?.readAllowed !== true) return { read: "", without: (args) => args, input: {} };
  return {
    read: 'IFS= read -r given; set -- "$@" "$given"; ',
    without: (args) => args.slice(0, -1),
    input: { stdin: `${searchPath}\n` },
  };
}

/** ripgrep's line about a binary file: `path: binary file matches (…)`, with no path when one file was named. */
const BINARY_NOTICE =
  /^(?:([\s\S]*): )?((?:binary file matches|WARNING: stopped searching binary file after match) \(found [^\n]*\))$/u;

/**
 * The lines of a grep run that may be shown, in the form it prints without `--null`. `output` was printed with a file name
 * and a NUL before every line, so a line can always be told from its file. Text whose file cannot be told is dropped; `cut`
 * says the sandbox dropped the middle of the output, which leaves such text. In `files` mode each line is a path.
 */
export async function allowedGrepOutput(
  output: string,
  mode: "content" | "files" | "count",
  searchPath: string,
  allows: (path: string) => Promise<boolean>,
  cut = false,
): Promise<string> {
  const kept: string[] = [];
  if (mode === "files") {
    const listed = output.split("\n").filter((line) => line.length > 0);
    return (await firstAllowed(listed, listed.length, allows)).map((line) => `${line}\n`).join("");
  }
  // Context groups are separated by `--`; one is kept only between two groups that are both shown.
  let separator = false;
  // The lines so far of a file name that holds a newline. In a cut output such text may be the end of a dropped line instead, so there it is dropped with the line it leads to.
  let begun: string | undefined;
  const keep = (line: string): void => {
    if (separator && kept.length > 0) kept.push("--");
    separator = false;
    kept.push(line);
  };
  for (const line of output.split("\n")) {
    const nameEnd = line.indexOf("\0");
    if (nameEnd === -1) {
      if (begun === undefined && line.length === 0) continue;
      if (begun === undefined && line === "--") {
        separator = true;
        continue;
      }
      const whole = begun === undefined ? line : `${begun}\n${line}`;
      const notice = BINARY_NOTICE.exec(whole);
      begun = notice === null ? whole : undefined;
      if (notice !== null && (await allows(notice[1] ?? searchPath)))
        keep(notice[1] === undefined || notice[1] === searchPath ? notice[2]! : whole);
      continue;
    }
    const file =
      begun === undefined ? line.slice(0, nameEnd) : `${begun}\n${line.slice(0, nameEnd)}`;
    const text = line.slice(nameEnd + 1);
    const unattributed = file.length === 0 || (begun !== undefined && cut);
    begun = undefined;
    if (unattributed) continue;
    if (!(await allows(file))) continue;
    // One named file is printed without its name, as both engines do.
    const joint = mode === "content" ? (/^\d+([:-])/u.exec(text)?.[1] ?? ":") : ":";
    keep(file === searchPath ? text : `${file}${joint}${text}`);
  }
  return kept.map((line) => `${line}\n`).join("");
}

/**
 * grep over what {@link unprotectedFindTests} lists, for a host without ripgrep. `$1` is the line cap, `$2` the number of `find` tests and
 * `$3` the number of grep options; the tests, the options and the path to search follow in that order. grep's "no match"
 * (1) is success; its errors reach stderr and make xargs exit non-zero.
 */
export const PROTECTED_POSIX_GREP = [
  "command -v grep >/dev/null 2>&1 || exit 127",
  // The numbers and lists are read in place: a sandbox that asks before a deploy cannot tell what a command runs
  // when its words come from variables the line itself sets, so it would ask before every search.
  // A grep stopped by `head` closing its pipe ends the walk (255); xargs's own remark about that is not an error of the search.
  `find -H "\${@: -1}" "\${@:4:$2}" -print0 | xargs -0 bash -c 'k="$1"; shift; [ "$#" -gt "$k" ] || exit 0; grep "$@" 2>&3; rc=$?; [ "$rc" -le 1 ] && exit 0; [ "$rc" -eq 2 ] && exit 1; exit 255' grep "$3" "\${@:4+$2:$3}" 3>&2 2>/dev/null | head -n "$1"`,
  'exit "${PIPESTATUS[1]}"',
].join("; ");

/** The exit code to report for {@link PROTECTED_POSIX_GREP}: grep's 2 for an error, 0 for a search that ran or was cut at its line cap. */
export function posixGrepExitCode(exitCode: number, capped: boolean): number {
  return exitCode === 0 || exitCode === 127
    ? exitCode
    : exitCode === 124 || (exitCode !== 123 && capped)
      ? 0
      : 2;
}
