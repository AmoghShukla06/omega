#!/usr/bin/env node
/**
 * Strip internal tracker ids from tracked file contents and rename tracked paths carrying
 * internal tracker ids, updating references and relative imports across the repository.
 *
 * Usage:
 *   node scripts/hygiene/strip-internal-refs.mjs --check [--root <dir>]
 *   node scripts/hygiene/strip-internal-refs.mjs --write [--root <dir>]
 *
 * Exit codes:
 *   0  clean (--check) or changes written (--write)
 *   1  changes needed (--check)
 *   2  invalid arguments or git failure
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";

// Assembled by concatenation so this script never matches the hygiene gate's own rules.
const TRACKER_PREFIX = "OME" + "-";
const TRACKER_OME_ANY = "[Oo][Mm]" + "[Ee][-_]?[0-9]{3,}";
const TRACKER_RL_ANY = "[Rr]" + "[Ll][-_]?[0-9]{4}";
const TRACKER_ID_CORE = `(?:${TRACKER_PREFIX}\\d{2,}[A-Za-z]?|${TRACKER_OME_ANY}|${TRACKER_RL_ANY})`;
const TRACKER_ID_ITEM = `${TRACKER_ID_CORE}(?:\\s+r\\d+)?`;
const TRACKER_ID_LIST = `${TRACKER_ID_ITEM}(?:\\s*(?:/|,|&|\\+)\\s*(?:${TRACKER_ID_ITEM}|\\d{2,}))*`;
const TRACKER_ID_PATTERN = new RegExp(`\\b${TRACKER_ID_CORE}\\b`, "g");
const TRACKER_ID_TEST = new RegExp(`\\b${TRACKER_ID_CORE}\\b`);

const PATH_ID_TOKEN = "(?:ome|rl)[-_]?\\d{2,}";
const PATH_ID_PATTERN = new RegExp(`(?:^|[/_.-])${PATH_ID_TOKEN}`, "i");
const PATH_SEGMENT_STRIP_PATTERN = new RegExp(
  `(?:^|(?<=[-_]))${PATH_ID_TOKEN}(?=[-_]|$|[a-z])`,
  "gi",
);

// Localized patterns that clean punctuation immediately adjacent to removed tracker ids
// without touching unrelated syntax on the same line (such as `() => {` or function calls).
const RECORDED_WITH_PAREN = new RegExp(
  `[ \\t]*\\(\\s*recorded with\\s+${TRACKER_ID_LIST}\\s*\\)`,
  "g",
);
const PAREN_ONLY_IDS = new RegExp(`[ \\t]*\\(\\s*${TRACKER_ID_LIST}\\s*\\)`, "g");
const PAREN_LEAD_IDS = new RegExp(
  `\\(\\s*${TRACKER_ID_LIST}(?:\\s*[:;,\\u2014\\u2013-]\\s*|[ \\t]+)`,
  "g",
);
const PAREN_TRAIL_IDS = new RegExp(
  `(?:[ \\t]*[,;][ \\t]*|[ \\t]+)${TRACKER_ID_LIST}[ \\t]*\\)`,
  "g",
);
const COMMENT_ONLY_LINE_END = new RegExp(`[ \\t]*//\\s*${TRACKER_ID_LIST}\\s*$`);
const DOCSTRING_LEAD_IDS = new RegExp(
  `("""|''')\\s*${TRACKER_ID_LIST}(?:\\s*[:\\u2014\\u2013-]\\s*|[ \\t]+)`,
  "g",
);
const COMMENT_LEAD_IDS = new RegExp(
  `((?:^|[ \\t])(?://|/\\*\\*?|\\*|#)[ \\t]*(?:----+\\s*)?)${TRACKER_ID_LIST}(?:\\s*[:\\u2014\\u2013-]\\s*|[ \\t]+)`,
  "g",
);
const QUOTE_LEAD_IDS = new RegExp(
  `(["'\`])\\s*${TRACKER_ID_LIST}(?:\\s*[:\\u2014\\u2013-]\\s*|[ \\t]+)`,
  "g",
);
const BRACKET_LEAD_IDS = new RegExp(
  `(\\[)\\s*${TRACKER_ID_LIST}(?:\\s*[:\\u2014\\u2013-]\\s*|[ \\t]+)`,
  "g",
);
const SLASH_PAIR_IDS = new RegExp(
  `\\b${TRACKER_ID_CORE}(?:\\s*/\\s*(?:${TRACKER_ID_CORE}|\\d{2,}))+(?:\\s*[:;\\u2014\\u2013-]\\s*|[ \\t]+)?`,
  "g",
);
const INLINE_CLAUSE_END = new RegExp(
  `[ \\t]+${TRACKER_ID_CORE}(?=[,;.?!](?!\\s*${TRACKER_ID_CORE}))`,
  "g",
);
const INLINE_FOLLOWED_HYPHEN = new RegExp(`\\b${TRACKER_ID_CORE}-(?=[A-Za-z0-9])`, "g");
const INLINE_WITH_SEP = new RegExp(
  `\\b${TRACKER_ID_CORE}[ \\t]*(?:[:;\\u2014\\u2013]|,[ \\t]+)[ \\t]*`,
  "g",
);
const INLINE_SURROUNDED_SPACE = new RegExp(`[ \\t]+${TRACKER_ID_CORE}[ \\t]+`, "g");
const INLINE_FOLLOWED_SPACE = new RegExp(`\\b${TRACKER_ID_CORE}[ \\t]+`, "g");
const INLINE_PRECEDED_SPACE = new RegExp(`[ \\t]+${TRACKER_ID_CORE}\\b`, "g");

const EXTENSION_PATTERN = /^(.+?)(\.(?:test|spec|test-helper|d)\.[a-z]+|\.[a-z]+)$/;
const DIRECTORY_RENAMES = Object.freeze({
  ["ome" + "82-adversary"]: "screen-adversary",
});

export function isIdNamedPath(repositoryPath) {
  return PATH_ID_PATTERN.test(repositoryPath.replace(/\\/g, "/"));
}

function stripSegmentId(segment) {
  if (Object.hasOwn(DIRECTORY_RENAMES, segment)) {
    return DIRECTORY_RENAMES[segment];
  }
  const match = EXTENSION_PATTERN.exec(segment);
  const stem = match ? match[1] : segment;
  const ext = match ? match[2] : "";
  const cleaned = stem
    .replace(PATH_SEGMENT_STRIP_PATTERN, "")
    .replace(/[-_]{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return `${cleaned || "regression"}${ext}`;
}

/**
 * Compute deterministic, collision-free renames for every tracked path matching PATH_ID_PATTERN.
 * Returns a Map<oldPath, newPath> sorted by oldPath.
 */
export function planPathRenames(trackedFiles) {
  const normalized = [...trackedFiles].map((p) => p.replace(/\\/g, "/")).sort();
  const idPaths = normalized.filter(isIdNamedPath);
  const idSet = new Set(idPaths);
  const occupied = new Set(normalized.filter((p) => !idSet.has(p)));
  const renames = new Map();

  for (const oldPath of idPaths) {
    const parts = oldPath.split("/");
    const candidate = parts.map(stripSegmentId).join("/");
    let target = candidate;
    if (occupied.has(target)) {
      const dir = posix.dirname(candidate);
      const base = posix.basename(candidate);
      const match = EXTENSION_PATTERN.exec(base);
      const stem = match ? match[1] : base;
      const ext = match ? match[2] : "";
      let counter = 2;
      while (occupied.has(target)) {
        const nextBase = `${stem}-${counter}${ext}`;
        target = dir === "." ? nextBase : `${dir}/${nextBase}`;
        counter += 1;
      }
    }
    occupied.add(target);
    if (target !== oldPath) {
      renames.set(oldPath, target);
    }
  }
  return renames;
}

const TRACKER_ID_CAPTURE = new RegExp(
  `\\b(?:(${TRACKER_PREFIX.slice(0, -1)})(-)(\\d{2,}[A-Za-z]?)|([Oo][Mm]${"[Ee]"})([-_]?)([0-9]{3,})|([Rr]${"[Ll]"})([-_]?)([0-9]{4}))\\b`,
  "g",
);
const BACKTICK_CODE_ID_RE = new RegExp(`\`(${TRACKER_ID_CORE})\``, "g");
const REGEX_LITERAL_RE = /\/(?:\\.|[^/\\\n])+\/[a-z]*/g;
const TEST_TITLE_LINE_RE = /^\s*(?:describe|it|test|suite|context)(?:\.[A-Za-z]+)*\s*\(/;
const COMMENT_OR_DOCSTRING_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#|"""|''')/;
const METADATA_OR_LOG_LINE_RE =
  /^\s*(?:"(?:reviewed|accepted|reason|tracking|note|description)"\s*:|console\.)/;
const QUOTED_LITERAL_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;
const PROSE_PREFIX_AFTER_ID_RE = new RegExp(
  `^\\s*${TRACKER_ID_CORE}(?:\\s*[:;\\u2014\\u2013]|\\s+-\\s+|\\s+round\\b|\\s+r\\d|-[A-Z0-9-]+\\s*:)`,
);
const PAREN_WRAPPED_ID_RE = new RegExp(`\\([^)]*\\b${TRACKER_ID_CORE}\\b[^)]*\\)`);
const BRACKET_WRAPPED_ID_RE = new RegExp(`\\[[^\\]]*\\b${TRACKER_ID_CORE}\\b[^\\]]*\\]`);

function neutralizeTrackerIds(text) {
  return text.replace(
    TRACKER_ID_CAPTURE,
    (_full, hPre, hSep, hNum, oPre, oSep, oNum, rPre, rSep, rNum) => {
      const prefix = hPre ?? oPre ?? rPre;
      const sep = hSep ?? oSep ?? rSep ?? "";
      const num = hNum ?? oNum ?? rNum;
      const neutral = /^[A-Z]/.test(prefix) ? "REF" : "ref";
      return `${neutral}${sep}${num}`;
    },
  );
}

/**
 * Inside non-title code string literals (and inline regex literals), replace tracker ids with
 * a case- and separator-preserving neutral token (`REF-<n>` / `ref-<n>` / `REF<n>` / `ref<n>`)
 * so data fixtures (empty-name refusal, temp dir prefixes, paired query/expected tokens, device
 * labels, credential markers) never silently break on `--write`.
 */
function substituteNonTitleStringLiterals(line) {
  if (COMMENT_OR_DOCSTRING_LINE_RE.test(line)) {
    // Preserve backticked code-example identifiers inside doc comments (e.g. `ref-2453`).
    if (BACKTICK_CODE_ID_RE.test(line)) {
      BACKTICK_CODE_ID_RE.lastIndex = 0;
      return line.replace(BACKTICK_CODE_ID_RE, (_m, id) => `\`${neutralizeTrackerIds(id)}\``);
    }
    return line;
  }
  if (TEST_TITLE_LINE_RE.test(line) || METADATA_OR_LOG_LINE_RE.test(line)) {
    return line;
  }

  // Find the start of any trailing // comment outside quotes so comments still strip cleanly.
  let codeEnd = line.length;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote !== null) {
      if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") {
      codeEnd = i;
      break;
    }
  }

  const codePart = line.slice(0, codeEnd);
  const commentPart = line.slice(codeEnd);
  if (!TRACKER_ID_TEST.test(codePart)) return line;

  let replacedCode = codePart.replace(QUOTED_LITERAL_RE, (literal) => {
    if (!TRACKER_ID_TEST.test(literal)) return literal;
    const inner = literal.slice(1, -1);
    const quoteChar = literal[0];
    // Skip parenthesized/bracketed annotations and colon/test-case-prefixed prose inside messages.
    if (
      PAREN_WRAPPED_ID_RE.test(inner) ||
      BRACKET_WRAPPED_ID_RE.test(inner) ||
      PROSE_PREFIX_AFTER_ID_RE.test(inner)
    ) {
      return literal;
    }
    return `${quoteChar}${neutralizeTrackerIds(inner)}${quoteChar}`;
  });

  if (TRACKER_ID_TEST.test(replacedCode)) {
    replacedCode = replacedCode.replace(REGEX_LITERAL_RE, (literal) =>
      TRACKER_ID_TEST.test(literal) ? neutralizeTrackerIds(literal) : literal,
    );
  }

  return replacedCode + commentPart;
}

/**
 * Strip internal tracker ids from a single line without changing line count or touching
 * unrelated syntax on the same line.
 */
export function stripTrackerIdsFromLine(line) {
  if (!TRACKER_ID_TEST.test(line)) return line;

  line = substituteNonTitleStringLiterals(line);
  if (!TRACKER_ID_TEST.test(line)) return line;

  let next = line;
  // 1. Trailing comment that contains only tracker id(s), e.g. `foo(); //` -> `foo();`
  // Only apply when code precedes the comment (not a comment-only line).
  if (/^\s*\S/.test(next) && !/^\s*(?:\/\/|\/\*|\*)/.test(next)) {
    const stripped = next.replace(COMMENT_ONLY_LINE_END, "");
    if (stripped !== next && !TRACKER_ID_TEST.test(stripped)) {
      return stripped;
    }
  }

  // Run structured removals up to 3 passes to handle chained refs like ``.
  for (let pass = 0; pass < 3 && TRACKER_ID_TEST.test(next); pass += 1) {
    const before = next;
    next = next.replace(RECORDED_WITH_PAREN, "");
    next = next.replace(PAREN_ONLY_IDS, "");
    next = next.replace(PAREN_LEAD_IDS, "(");
    next = next.replace(PAREN_TRAIL_IDS, ")");
    next = next.replace(DOCSTRING_LEAD_IDS, "$1");
    next = next.replace(COMMENT_LEAD_IDS, "$1");
    next = next.replace(QUOTE_LEAD_IDS, "$1");
    next = next.replace(BRACKET_LEAD_IDS, "$1");
    if (next === before) break;
  }

  if (TRACKER_ID_TEST.test(next)) {
    next = next.replace(SLASH_PAIR_IDS, "");
    next = next.replace(INLINE_CLAUSE_END, "");
    next = next.replace(INLINE_FOLLOWED_HYPHEN, "");
    next = next.replace(INLINE_WITH_SEP, "");
    next = next.replace(INLINE_SURROUNDED_SPACE, " ");
    next = next.replace(INLINE_FOLLOWED_SPACE, "");
    next = next.replace(INLINE_PRECEDED_SPACE, "");
    next = next.replace(TRACKER_ID_PATTERN, "");
  }

  return next.replace(/[ \t]+$/g, "");
}

export function stripTrackerIdsFromContent(content) {
  if (content.includes("\0") || !TRACKER_ID_TEST.test(content)) {
    return content;
  }
  const hasCrlf = content.includes("\r\n");
  const lines = content.split(/\r?\n/);
  let changed = false;
  const out = lines.map((line) => {
    const updated = stripTrackerIdsFromLine(line);
    if (updated !== line) changed = true;
    return updated;
  });
  return changed ? out.join(hasCrlf ? "\r\n" : "\n") : content;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripExt(basename) {
  const match = EXTENSION_PATTERN.exec(basename);
  return match ? match[1] : basename;
}

/**
 * Build ordered text replacements for renamed paths (exact repo paths, directory segments,
 * ESM relative import specifiers, and basename/stem references).
 */
export function buildPathReferenceRewriter(renames) {
  if (renames.size === 0) return (content) => content;

  const pairs = [];
  const seenFrom = new Set();

  const addPair = (from, to) => {
    if (!from || from === to || seenFrom.has(from)) return;
    seenFrom.add(from);
    pairs.push([from, to]);
  };

  for (const [oldDir, newDir] of Object.entries(DIRECTORY_RENAMES)) {
    addPair(oldDir, newDir);
  }

  for (const [oldPath, newPath] of renames) {
    addPair(oldPath, newPath);
    const oldBase = posix.basename(oldPath);
    const newBase = posix.basename(newPath);
    if (oldBase !== newBase && PATH_ID_PATTERN.test(oldBase)) {
      addPair(oldBase, newBase);
      const oldJs = oldBase.replace(/\.tsx?$/, ".js");
      const newJs = newBase.replace(/\.tsx?$/, ".js");
      if (oldJs !== oldBase) addPair(oldJs, newJs);

      const oldStem = stripExt(oldBase);
      const newStem = stripExt(newBase);
      if (oldStem !== newStem && PATH_ID_PATTERN.test(oldStem)) {
        addPair(oldStem, newStem);
      }
    }
  }

  pairs.sort((a, b) => b[0].length - a[0].length);
  if (pairs.length === 0) return (content) => content;

  const map = new Map(pairs);
  const pattern = new RegExp(pairs.map(([from]) => escapeRegExp(from)).join("|"), "g");

  return (content) => {
    if (content.includes("\0")) return content;
    return content.replace(pattern, (matched) => map.get(matched) ?? matched);
  };
}

function listTrackedFiles(repositoryRoot) {
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: repositoryRoot,
    encoding: null,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    throw new Error(
      `git ls-files -z failed: ${result.stderr?.toString("utf8") || result.error?.message}`,
    );
  }
  const stdout = result.stdout;
  if (stdout.length === 0) return [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const paths = [];
  let start = 0;
  for (let i = 0; i < stdout.length; i += 1) {
    if (stdout[i] !== 0) continue;
    paths.push(decoder.decode(stdout.subarray(start, i)));
    start = i + 1;
  }
  return paths;
}

function isRegularFile(absolutePath) {
  try {
    return statSync(absolutePath).isFile();
  } catch {
    return false;
  }
}

function runGitMv(repositoryRoot, oldPath, newPath) {
  const newAbs = resolve(repositoryRoot, newPath);
  mkdirSync(dirname(newAbs), { recursive: true });
  const result = spawnSync("git", ["mv", "--", oldPath, newPath], {
    cwd: repositoryRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `git mv ${oldPath} -> ${newPath} failed: ${result.stderr || result.error?.message}`,
    );
  }
}

function pruneEmptyParentDirs(repositoryRoot, oldPath) {
  let dir = dirname(resolve(repositoryRoot, oldPath));
  const root = resolve(repositoryRoot);
  while (dir !== root && dir.startsWith(root)) {
    try {
      rmSync(dir, { recursive: false });
    } catch {
      break;
    }
    dir = dirname(dir);
  }
}

export function runStripInternalRefs(repositoryRoot, { write = false } = {}) {
  const trackedFiles = listTrackedFiles(repositoryRoot);
  const renames = planPathRenames(trackedFiles);
  const rewriteRefs = buildPathReferenceRewriter(renames);

  const modifiedFiles = [];
  for (const relPath of trackedFiles) {
    // Citation lockfiles are regenerated via scripts/check-public-docs.mjs --update-lock.
    if (relPath.startsWith("docs/citations.lock/")) continue;
    const absPath = resolve(repositoryRoot, relPath);
    if (!isRegularFile(absPath)) continue;
    const original = readFileSync(absPath, "utf8");
    if (original.includes("\0")) continue;

    let updated = rewriteRefs(original);
    updated = stripTrackerIdsFromContent(updated);
    if (updated !== original) {
      modifiedFiles.push(relPath);
      if (write) {
        writeFileSync(absPath, updated, "utf8");
      }
    }
  }

  const renamedEntries = [...renames.entries()];
  if (write) {
    for (const [oldPath, newPath] of renamedEntries) {
      if (existsSync(resolve(repositoryRoot, oldPath))) {
        runGitMv(repositoryRoot, oldPath, newPath);
        pruneEmptyParentDirs(repositoryRoot, oldPath);
      }
    }
  }

  return {
    clean: modifiedFiles.length === 0 && renamedEntries.length === 0,
    modifiedCount: modifiedFiles.length,
    renamedCount: renamedEntries.length,
    modifiedFiles,
    renames: renamedEntries,
  };
}

function parseArgs(argv) {
  let mode = null;
  let root = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      if (mode && mode !== "check") return null;
      mode = "check";
    } else if (arg === "--write") {
      if (mode && mode !== "write") return null;
      mode = "write";
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) return null;
      root = resolve(next);
      i += 1;
    } else {
      return null;
    }
  }
  if (!mode) return null;
  return { mode, root };
}

function runCli() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(
      "Usage: node scripts/hygiene/strip-internal-refs.mjs (--check | --write) [--root <dir>]",
    );
    process.exitCode = 2;
    return;
  }
  try {
    const result = runStripInternalRefs(parsed.root, { write: parsed.mode === "write" });
    if (parsed.mode === "check") {
      if (result.clean) {
        console.log("strip-internal-refs: clean (0 files to update, 0 paths to rename).");
        return;
      }
      console.error(
        `strip-internal-refs: ${result.modifiedCount} file(s) need content updates and ${result.renamedCount} path(s) need renaming. Run with --write.`,
      );
      for (const file of result.modifiedFiles.slice(0, 20)) {
        console.error(`  modify: ${file}`);
      }
      if (result.modifiedFiles.length > 20) {
        console.error(`  ... and ${result.modifiedFiles.length - 20} more modified file(s)`);
      }
      for (const [from, to] of result.renames.slice(0, 20)) {
        console.error(`  rename: ${from} -> ${to}`);
      }
      if (result.renames.length > 20) {
        console.error(`  ... and ${result.renames.length - 20} more path(s)`);
      }
      process.exitCode = 1;
      return;
    }
    console.log(
      `strip-internal-refs: updated ${result.modifiedCount} file(s) and renamed ${result.renamedCount} path(s).`,
    );
  } catch (error) {
    console.error(
      `strip-internal-refs failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
