import { readFileSync } from "node:fs";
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
  const rules = files.flatMap((file) => parseIgnoreFile(file));

  const isIgnored = (relativePath: string): string | undefined => {
    const normalized = normalizeRelativePath(relativePath);
    if (normalized === undefined) return undefined;
    const ancestors = pathAncestors(normalized);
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
  };

  return {
    files,
    globs: rules.map((rule) => rule.glob),
    isIgnored,
    isIgnoredAbsolute: async (absolutePath: string) => {
      const resolved = path.resolve(absolutePath);
      if (resolved !== workspace && !resolved.startsWith(`${workspace}${path.sep}`))
        return undefined;
      return isIgnored(path.relative(workspace, resolved));
    },
  };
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
