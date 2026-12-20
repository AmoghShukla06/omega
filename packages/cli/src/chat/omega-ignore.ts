import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { matchGlob } from "@omega/core";

export const OMEGA_IGNORE_FILE = ".omegaignore";

type IgnoreRule = {
  readonly glob: string;
  readonly negated: boolean;
  readonly source: string;
};

export interface OmegaIgnoreMatcher {
  readonly files: readonly string[];
  readonly globs: readonly string[];
  readonly isIgnored: (relativePath: string) => string | undefined;
  readonly isIgnoredAbsolute: (absolutePath: string) => Promise<string | undefined>;
}

/**
 * Loads the project and user ignore files once when a chat sandbox starts.
 * The syntax intentionally follows the useful, predictable part of gitignore:
 * comments, negation, rooted patterns, directory patterns, and glob wildcards.
 */
export function loadOmegaIgnore(root: string, home = os.homedir()): OmegaIgnoreMatcher {
  const workspace = path.resolve(root);
  const candidates = [path.join(home, OMEGA_IGNORE_FILE), path.join(workspace, OMEGA_IGNORE_FILE)];
  const files = [...new Set(candidates)].filter((file) => {
    try {
      return readFileSync(file, "utf8").length >= 0;
    } catch {
      return false;
    }
  });
  const workspaceBases = [...new Set([workspace, realpathOrSelf(workspace)])];
  const ruleSets = files.map((file) => parseIgnoreFile(file));
  const rules = ruleSets.flat();

  // Each file is evaluated on its own and a match in any file ignores the path, so a project's `!pattern`
  // can never re-include what the user's own ~/.omegaignore keeps out.
  const isIgnored = (relativePath: string): string | undefined => {
    const normalized = normalizeRelativePath(relativePath);
    if (normalized === undefined) return undefined;
    const ancestors = pathAncestors(normalized);
    for (const fileRules of ruleSets) {
      const matched = matchIgnoreRules(fileRules, ancestors);
      if (matched !== undefined) return matched;
    }
    return undefined;
  };

  return {
    files,
    globs: rules.map((rule) => rule.glob),
    isIgnored,
    // The sandbox also asks about the real path a symlink resolves to, which is under the workspace's real path.
    isIgnoredAbsolute: async (absolutePath: string) => {
      const resolved = path.resolve(absolutePath);
      const base = workspaceBases.find(
        (candidate) => resolved === candidate || resolved.startsWith(`${candidate}${path.sep}`),
      );
      return base === undefined ? undefined : isIgnored(path.relative(base, resolved));
    },
  };
}

/** The source of the rule that leaves this path ignored under one file's rules, or undefined. */
function matchIgnoreRules(
  rules: readonly IgnoreRule[],
  ancestors: readonly string[],
): string | undefined {
  let ignored = false;
  let matched: string | undefined;
  for (const ancestor of ancestors) {
    for (const rule of rules) {
      if (!matchGlob(rule.glob, [ancestor]).includes(ancestor)) continue;
      if (rule.negated) {
        ignored = false;
        matched = undefined;
      } else {
        ignored = true;
        matched = rule.source;
      }
    }
  }
  return ignored ? matched : undefined;
}

function parseIgnoreFile(file: string): IgnoreRule[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const rules: IgnoreRule[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trimEnd();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const unescaped = trimmed.startsWith("\\#") ? trimmed.slice(1) : trimmed;
    const negated = unescaped.startsWith("!");
    const pattern = (negated ? unescaped.slice(1) : unescaped).replace(/^\\!/u, "!");
    if (pattern.length === 0) continue;
    const directoryOnly = pattern.endsWith("/");
    const rooted = pattern.startsWith("/");
    const body = pattern.replace(/^\/+|\/+$/gu, "");
    if (body.length === 0) continue;
    const glob = directoryOnly ? toIgnoreGlob(body, rooted) : toIgnoreGlob(body, rooted);
    rules.push({ glob, negated, source: `${OMEGA_IGNORE_FILE}: ${trimmed}` });
  }
  return rules;
}

function realpathOrSelf(directory: string): string {
  try {
    return realpathSync(directory);
  } catch {
    return directory;
  }
}

function toIgnoreGlob(pattern: string, rooted: boolean): string {
  const normalized = pattern.replace(/\\/gu, "/");
  if (rooted || normalized.includes("/")) return normalized;
  return `**/${normalized}`;
}

function normalizeRelativePath(value: string): string | undefined {
  const normalized = value.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (
    normalized.length === 0 ||
    normalized === "." ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === "..")
  ) {
    return undefined;
  }
  return normalized;
}

function pathAncestors(relativePath: string): string[] {
  const parts = relativePath.split("/");
  return parts.map((_part, index) => parts.slice(0, index + 1).join("/"));
}
