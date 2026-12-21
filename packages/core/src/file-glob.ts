/**
 * file-glob.ts — glob SEMANTICS for file discovery. The compiler is `glob-match.ts`; this module
 * only supplies the two rules a file-search tool needs on top of it, and does not restate them.
 *
 * The defect this closes: `find_files` shelled `find "$path" -type f -name "$pattern"`, and
 * `find -name` matches the BASENAME only. So `**\/*.ts` — the convention in every comparable harness,
 * and the syntax our own schema called a "glob" — returned `{"count":0}` against a tree full of
 * TypeScript, with exit code 0 and no error. A silent empty result is worse than a failure: the
 * agent concludes the files do not exist and answers confidently wrong.
 *
 * The rules, taken from ripgrep because ripgrep does the search when it is installed and the two
 * must not disagree:
 *   1. a pattern with no `/` matches the basename at any depth (`*.ts` finds `src/deep/a.ts`)
 *   2. a pattern with `/` is anchored at the search root (`src/**\/*.ts`)
 */
import { matchGlob } from "./glob-match.js";

/** A pattern with no separator is a basename match, which is what a user means by `*.ts`. */
export function globIsBasenameOnly(pattern: string): boolean {
  return !pattern.includes("/");
}

/** Apply rule 1 by making the depth explicit, so one compiler handles both rules. */
export function normalizeSearchGlob(pattern: string): string {
  const cleaned = pattern.replace(/\\/gu, "/").replace(/^\.\//u, "");
  return globIsBasenameOnly(cleaned) ? `**/${cleaned}` : cleaned;
}

export interface GlobSearchOptions {
  /** Ignore files matching these additional globs. */
  readonly ignoreGlobs?: readonly string[];
  /** Ignore files loaded from these paths. */
  readonly ignoreFiles?: readonly string[];
  /** Include files git would ignore. */
  readonly includeIgnored?: boolean;
  /** Include dotfiles and dot-directories. */
  readonly includeHidden?: boolean;
}

/** Argument vector for `rg --files`, which is glob-correct AND `.gitignore`-aware for free. */
export function ripgrepFileListArgs(pattern: string, searchPath: string, options: GlobSearchOptions = {}): string[] {
  const args = ["--files", "--glob", pattern];
  for (const glob of options.ignoreGlobs ?? []) args.push("--glob", `!${glob}`);
  for (const file of options.ignoreFiles ?? []) args.push("--ignore-file", file);
  if (options.includeIgnored === true) args.push("--no-ignore");
  if (options.includeHidden === true) args.push("--hidden");
  args.push("--", searchPath);
  return args;
}

/**
 * Filter a `find`-style listing down to the paths matching `pattern`. Used only on the fallback path
 * (no ripgrep), where `find` lists and WE glob — so the semantics stay identical either way.
 */
export function filterPathsByGlob(
  paths: readonly string[],
  pattern: string,
  searchPath: string,
  options: Pick<GlobSearchOptions, "includeHidden" | "ignoreGlobs"> = {}
): string[] {
  const normalizedSearch = searchPath.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/").replace(/\/+$/u, "");
  const prefix = normalizedSearch === "." || normalizedSearch === "" ? "." : normalizedSearch.replace(/^\.\//u, "");
  const relativeByPath = new Map<string, string>();
  for (const candidate of paths) {
    const normalized = candidate.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/").replace(/^\.\//u, "");
    const relative = normalized.startsWith(`${prefix}/`) ? normalized.slice(prefix.length + 1) : normalized;
    if (options.includeHidden !== true && relative.split("/").some((segment) => segment.length > 1 && segment.startsWith("."))) {
      continue;
    }
    relativeByPath.set(relative, candidate);
  }
  const matched = matchGlob(normalizeSearchGlob(pattern), [...relativeByPath.keys()]);
  return withoutIgnoredPaths(matched.map((relative) => relativeByPath.get(relative) ?? relative), options.ignoreGlobs ?? []);
}

/**
 * Drops each listed path an ignore glob covers, as ripgrep skips it: the path itself or a directory above it matches, so
 * `**\/customer-data` hides `customer-data/a.txt`. Ignore globs are relative to the workspace root, which a listing does not
 * mark (it may start in a subdirectory, or be absolute), so each glob is tried at every depth: a rooted rule also hides the
 * same path further down, erring on the side of hiding.
 */
function withoutIgnoredPaths(listed: readonly string[], ignoreGlobs: readonly string[]): string[] {
  const keys = listed.map((entry) => entry.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/").replace(/^(?:\.?\/)+/u, ""));
  const hidden = new Set<string>();
  for (const glob of ignoreGlobs) {
    const body = glob.replace(/\\/gu, "/").replace(/^(?:\.?\/|\*\*\/)+/u, "").replace(/\/+$/u, "");
    if (body.length === 0) continue;
    for (const key of [...matchGlob(`**/${body}`, keys), ...matchGlob(`**/${body}/**`, keys)]) hidden.add(key);
  }
  return listed.filter((_entry, index) => !hidden.has(keys[index]!));
}
