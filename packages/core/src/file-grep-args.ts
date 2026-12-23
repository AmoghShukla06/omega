/**
 * file-grep-args.ts — build the argument vector for content search.
 *
 * The old `grep` tool could express four things: pattern, path, ignore-case, and a line cap. That is
 * thin next to the field, and the gaps cost real turns: no way to restrict to `*.ts`, no way to
 * search for a literal string containing regex metacharacters, no way to see the lines AROUND a hit,
 * and no protection from a minified bundle whose single 2MB line lands whole in the context window.
 *
 * ripgrep does the work when it is installed (fast, and `.gitignore`-aware, which is usually what a
 * user means). The POSIX `grep` fallback covers what it can and SAYS what it dropped, because a
 * silently weaker search is how an agent concludes that code does not exist.
 */

export type GrepOutputMode = "content" | "files" | "count";

export interface GrepToolRequest {
  readonly pattern: string;
  readonly path: string;
  readonly ignoreCase?: boolean;
  /** Treat `pattern` as a literal string, not a regex. */
  readonly literal?: boolean;
  /** Restrict to files matching this glob, e.g. `*.ts` or `src/**\/*.rs`. */
  readonly glob?: string;
  /** Lines of context on each side of a match. */
  readonly context?: number;
  readonly mode?: GrepOutputMode;
  readonly includeIgnored?: boolean;
  readonly includeHidden?: boolean;
  /** Characters per line before the line is elided. Keeps a minified bundle out of the context. */
  readonly maxColumns?: number;
}

export const GREP_DEFAULT_MAX_COLUMNS = 400;

export interface GrepArgumentPlan {
  readonly ripgrep: readonly string[];
  readonly posix: readonly string[];
  /** Requested capabilities the POSIX fallback cannot honour — reported, never silently dropped. */
  readonly posixDropped: readonly string[];
}

/** What a search over a sandbox with protected paths adds: every line names its file, and the protected paths are left out. */
export interface GrepProtection {
  /** ripgrep globs that leave out the protected paths. They follow the request's own glob, because the last matching glob wins. */
  readonly ripgrepGlobs: readonly string[];
  /** The `grep` options that leave out protected names, after the request's own `--include` for the same reason. */
  readonly grepOptions: readonly string[];
}

/**
 * Both argument vectors for one request, so the caller can fall back without re-deriving intent. With `protection`, the
 * `grep` vector has no path: `find` lists what it reads.
 */
export function buildGrepArgs(request: GrepToolRequest, protection?: GrepProtection): GrepArgumentPlan {
  const mode = request.mode ?? "content";
  const maxColumns = Math.max(40, Math.trunc(request.maxColumns ?? GREP_DEFAULT_MAX_COLUMNS));

  const ripgrep = ["--no-heading", "--color=never", "--max-columns", String(maxColumns), "--max-columns-preview"];
  if (mode === "content") ripgrep.push("--line-number");
  if (mode === "files") ripgrep.push("--files-with-matches");
  if (mode === "count") ripgrep.push("--count-matches");
  if (request.ignoreCase === true) ripgrep.push("--ignore-case");
  if (request.literal === true) ripgrep.push("--fixed-strings");
  if (request.includeIgnored === true) ripgrep.push("--no-ignore");
  if (request.includeHidden === true) ripgrep.push("--hidden");
  if (request.glob !== undefined && request.glob.length > 0) ripgrep.push("--glob", request.glob);
  if (mode === "content" && request.context !== undefined && request.context > 0) {
    ripgrep.push("--context", String(Math.min(20, Math.trunc(request.context))));
  }
  // `--null` ends the file name with a NUL, so a line can be told from its file whatever either contains.
  const named = protection === undefined ? [] : mode === "files" ? ["--with-filename"] : ["--with-filename", "--null"];
  ripgrep.push(...named, ...(protection?.ripgrepGlobs ?? []).flatMap((glob) => ["--glob", glob]));
  ripgrep.push("--regexp", request.pattern, "--", request.path);

  const posixDropped: string[] = [];
  const posix = ["-r", "-I", ...(protection === undefined ? [] : mode === "files" ? ["-H"] : ["-H", "--null"])];
  if (mode === "content") posix.push("-n");
  if (mode === "files") posix.push("-l");
  if (mode === "count") posix.push("-c");
  if (request.ignoreCase === true) posix.push("-i");
  // Extended regex, as ripgrep reads it: `a|b` alternates and `\(` is a literal paren. Basic grep reads both the
  // other way round, so `a|b` found nothing and `call\(` failed with "Unmatched ( or \(".
  posix.push(request.literal === true ? "-F" : "-E");
  if (mode === "content" && request.context !== undefined && request.context > 0) {
    posix.push("-C", String(Math.min(20, Math.trunc(request.context))));
  }
  if (request.glob !== undefined && request.glob.length > 0) {
    // `grep --include` is a basename glob only; an anchored path glob cannot be expressed.
    const basenameOnly = !request.glob.includes("/");
    if (basenameOnly) posix.push(`--include=${request.glob}`);
    else posixDropped.push(`glob '${request.glob}' (grep matches basenames only)`);
  }
  posix.push(...(protection?.grepOptions ?? []));
  if (request.includeIgnored !== true) posixDropped.push(".gitignore filtering (needs ripgrep)");
  if (request.includeHidden === true) posixDropped.push("hidden-file control (grep always descends into dotfiles)");
  // grep -E has no Perl classes or groups: `\d` quietly matches the letter d, so name it rather than miss in silence.
  if (request.literal !== true && /\\[dD]|\(\?|[*+?}]\?/u.test(request.pattern)) {
    posixDropped.push("Perl-style regex syntax (\\d, (?...), lazy quantifiers); use POSIX forms such as [0-9]");
  }
  posixDropped.push(`per-line length cap of ${maxColumns} characters`);
  posix.push("-e", request.pattern, "--", ...(protection === undefined ? [request.path] : []));

  return { ripgrep, posix, posixDropped };
}
