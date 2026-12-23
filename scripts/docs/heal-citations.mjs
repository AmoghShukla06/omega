#!/usr/bin/env node
/**
 * Repoint `path/file.ts:123` citations in the public docs after the code they cite has moved.
 *
 * The docs gate (scripts/check-public-docs.mjs) proves a cited line exists, not that it still holds
 * what the page describes, so when code moves a citation silently points at other code. This tool
 * reads git history to put each citation back on the lines it was written against. It scans the same
 * pages with the same citation parser as the gate.
 *
 *   1. `git blame --porcelain` on the page (the working-tree file) gives C, the commit that last
 *      changed the page line holding the citation.
 *   2. The cited file is read at C (`git cat-file`, i.e. `git show C:path`), and the cited range's
 *      text is taken from it.
 *   3. `git diff --no-index -U0` from that blob to the working-tree file gives the hunks, and each end
 *      of the range is translated through them. When a cited line itself changed, the working-tree
 *      file is searched for the exact trimmed text of the original line; the match nearest the
 *      translated position wins, and a tie, no match, or text too generic to search (fewer than four
 *      letters, digits or underscores, like `}`) leaves the citation UNRESOLVED. For the first line
 *      that is the rule; for the last line of a range, a failed search keeps the range's length and
 *      flags `rangeEndGuessed`.
 *
 * Statuses:
 *   unchanged     the numbers still point at the same text (also: the page line is not committed yet,
 *                 so C is the working tree). `contentChanged` flags a range whose lines were edited in
 *                 place since C.
 *   moved         new numbers; `--fix` rewrites them in the page.
 *   unresolved    a person must look; `reason` says why.
 *   file-missing  the cited path is not a repo-relative file in the working tree (the gate's citation
 *                 check reports these too).
 *
 * KNOWN GAPS, so a clean report is not read as more than it is:
 *   - The premise is that a citation was right when its page line was last edited. Any edit to that
 *     line (a typo fix, a sync commit) moves C forward, and a citation that was already wrong by then
 *     reports as unchanged. "unchanged" means "unchanged since the page line was last edited", not
 *     "verified". The citation-lock check in check-public-docs.mjs is the durable guard.
 *   - A page committed before the code it cites (the file is absent at C, or shorter than the range)
 *     is unresolved.
 *   - A citation whose first line was edited in place is unresolved even if the code is still there.
 *   - `#L10-L20` fragments on links are not citations here and are not repointed.
 *
 * Read-only unless --fix. git runs with GIT_OPTIONAL_LOCKS=0; blobs are read with cat-file and diffed
 * with `git diff --no-index` against a temporary copy, so the index is never refreshed or written.
 * `--fix` writes only the pages, and only the citations it reports as moved.
 *
 *   node scripts/docs/heal-citations.mjs                    # report; nothing is written
 *   node scripts/docs/heal-citations.mjs --json             # one record per citation
 *   node scripts/docs/heal-citations.mjs --fix              # rewrite moved citations in the pages
 *   node scripts/docs/heal-citations.mjs --paths docs/public-docs/guides,README.md --verbose
 *   node scripts/docs/heal-citations.mjs --root <repo>
 *
 * Exit codes: 0 nothing moved (or --fix rewrote everything that moved), nothing unresolved, nothing
 * missing; 1 otherwise; 2 bad arguments or not a git work tree.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  UsageError,
  citedTextSignature,
  createTree,
  extractCitations,
  findTextLines,
  formatCitation,
  proseLines,
  readCitationLock,
  repoRelative,
  scanMarkdown,
  selectFiles,
  toLines
} from "../check-public-docs.mjs";
import { defaultCitationLock } from "./gates/_citation-lock-shards.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const STATUSES = ["unchanged", "moved", "unresolved", "file-missing"];
const ZERO_COMMIT = /^0+$/;

// ---------------------------------------------------------------------------------------------
// Parsing git output
// ---------------------------------------------------------------------------------------------

/** `git blame --porcelain` to an array: index = page line - 1, value = commit, or null when uncommitted. */
export function parseBlamePorcelain(text) {
  const commits = [];
  for (const line of String(text).split("\n")) {
    const header = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ (\d+)(?: \d+)?$/.exec(line);
    if (header) commits[Number(header[2]) - 1] = ZERO_COMMIT.test(header[1]) ? null : header[1];
  }
  return commits;
}

/** Hunk headers of a unified diff. A missing count means 1. */
export function parseHunks(diffText) {
  const hunks = [];
  for (const line of String(diffText).split("\n")) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) continue;
    hunks.push({
      oldStart: Number(match[1]),
      oldCount: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] === undefined ? 1 : Number(match[4])
    });
  }
  return hunks;
}

/**
 * Where old line `line` is in the new file. `clean` is false when that line was changed or deleted;
 * `line` is then a projection into the hunk's new side, used as the "nearest to" point of a search.
 *
 * With -U0, a hunk that removes nothing (`@@ -5,0 +6,3 @@`) names the line BEFORE the insertion: old
 * lines 1..5 stay put and old line 6 becomes 9. Likewise `+c,0` names the new line before a deletion.
 */
export function mapLine(hunks, line) {
  let offset = 0;
  for (const hunk of hunks) {
    const first = hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart;
    if (line < first) break;
    if (line < first + hunk.oldCount) {
      const newFirst = hunk.newCount === 0 ? hunk.newStart + 1 : hunk.newStart;
      return { line: newFirst + Math.min(line - first, Math.max(hunk.newCount - 1, 0)), clean: false };
    }
    offset += hunk.newCount - hunk.oldCount;
  }
  return { line: line + offset, clean: true };
}

/** Enough letters, digits or underscores that a text match means something (`}` or `});` does not). */
export function isSearchable(text) {
  return text.replace(/\W/g, "").length >= 4;
}

/** The nearest line whose trimmed text is `text`, or a reason there is no single answer. */
export function locateText(lines, text, near, { atLeast = 1 } = {}) {
  if (!isSearchable(text)) return { reason: `the line ${JSON.stringify(text)} is too generic to search for` };
  const matches = findTextLines(lines, text, near).filter((line) => line >= atLeast);
  if (matches.length === 0) return { reason: `its text ${JSON.stringify(text)} is no longer in the file` };
  if (matches.length > 1 && Math.abs(matches[0] - near) === Math.abs(matches[1] - near)) {
    return { reason: `its text ${JSON.stringify(text)} is equally near lines ${matches[0]} and ${matches[1]}` };
  }
  return { line: matches[0] };
}

/**
 * Translate the cited range [start, end] of `oldLines` (the file at C) into `newLines` (the working
 * tree) through `hunks`. Returns { status, via, newStart, newEnd, contentChanged, rangeEndGuessed } or
 * { status: "unresolved", reason }.
 */
export function translateRange({ oldLines, newLines, hunks, start, end }) {
  if (start < 1 || end < start || end > oldLines.length) {
    return { status: "unresolved", reason: `the cited range is past the end of the file at that commit (${oldLines.length} lines)` };
  }
  const head = mapLine(hunks, start);
  let newStart = head.line;
  let via = "diff";
  if (!head.clean) {
    const found = locateText(newLines, oldLines[start - 1].trim(), head.line);
    if (found.reason) return { status: "unresolved", reason: `the first cited line changed and ${found.reason}` };
    newStart = found.line;
    via = "search";
  }
  let newEnd = newStart;
  let rangeEndGuessed = false;
  if (end > start) {
    const tail = mapLine(hunks, end);
    if (tail.clean && tail.line >= newStart) {
      newEnd = tail.line;
    } else {
      const found = locateText(newLines, oldLines[end - 1].trim(), tail.line, { atLeast: newStart });
      if (found.line !== undefined) newEnd = found.line;
      else {
        newEnd = Math.min(newStart + (end - start), newLines.length);
        rangeEndGuessed = true;
      }
    }
  }
  if (newStart > newLines.length) return { status: "unresolved", reason: `the range maps past the end of the working-tree file (${newLines.length} lines)` };
  const was = oldLines.slice(start - 1, end).map((line) => line.trim()).join("\n");
  const now = newLines.slice(newStart - 1, newEnd).map((line) => line.trim()).join("\n");
  return {
    status: newStart === start && newEnd === end ? "unchanged" : "moved",
    via,
    newStart,
    newEnd,
    contentChanged: was !== now,
    ...(rangeEndGuessed ? { rangeEndGuessed } : {})
  };
}

// ---------------------------------------------------------------------------------------------
// git, read-only
// ---------------------------------------------------------------------------------------------

function git(root, args, { input, buffer = false, okStatuses = [0] } = {}) {
  const result = spawnSync("git", ["-C", root, ...args], {
    input: input === undefined ? undefined : Buffer.from(input, "utf8"),
    encoding: buffer ? "buffer" : "utf8",
    maxBuffer: 1 << 30,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }
  });
  if (result.error) throw result.error;
  if (!okStatuses.includes(result.status)) {
    throw new Error(`git ${args.join(" ")} exited ${result.status}: ${String(result.stderr).trim().slice(0, 400)}`);
  }
  return result.stdout;
}

/** `git cat-file --batch-check` for `<commit>:./<path>` specs: an oid, or null when missing. */
function blobIds(root, specs) {
  if (specs.length === 0) return [];
  const lines = git(root, ["cat-file", "--batch-check"], { input: `${specs.join("\n")}\n` }).split("\n");
  return specs.map((_spec, index) => {
    const match = /^([0-9a-f]{40,64}) blob \d+$/.exec(lines[index] ?? "");
    return match ? match[1] : null;
  });
}

/** Blob contents by oid, one `git cat-file --batch` for all of them. */
function blobContents(root, oids) {
  const out = new Map();
  if (oids.length === 0) return out;
  const buffer = git(root, ["cat-file", "--batch"], { input: `${oids.join("\n")}\n`, buffer: true });
  let at = 0;
  for (const oid of oids) {
    const newline = buffer.indexOf(10, at);
    const header = buffer.subarray(at, newline).toString("utf8");
    const match = /^([0-9a-f]{40,64}) \w+ (\d+)$/.exec(header);
    if (!match) throw new Error(`git cat-file --batch: unexpected header ${JSON.stringify(header)} for ${oid}`);
    const size = Number(match[2]);
    out.set(oid, buffer.subarray(newline + 1, newline + 1 + size).toString("utf8"));
    at = newline + 1 + size + 1;
  }
  return out;
}

/** The commit behind each line of the working-tree page; a page staged but not in HEAD is all uncommitted. */
function blamePage(root, file) {
  try {
    return parseBlamePorcelain(git(root, ["blame", "--porcelain", "--", file]));
  } catch (error) {
    if (/no such path/.test(error.message)) return [];
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Healing
// ---------------------------------------------------------------------------------------------

/** True when the working-tree lines for this citation already match a lock entry on this page for the same cited file. */
function matchesCitationLock(citationLock, record, newLines) {
  if (!citationLock?.exists || citationLock.error || !citationLock.docs) return false;
  if (record.start < 1 || record.end < record.start || record.end > newLines.length) return false;
  const pageLock = Object.hasOwn(citationLock.docs, record.file) ? citationLock.docs[record.file] : null;
  if (!pageLock || typeof pageLock !== "object") return false;
  const sig = citedTextSignature(newLines, record.start, record.end);
  const direct = Object.hasOwn(pageLock, record.citation) ? pageLock[record.citation] : null;
  if (Array.isArray(direct) && direct.some((entry) => entry && entry.text === sig.text && entry.sha === sig.sha)) {
    return true;
  }
  // Same rule as check-public-docs.mjs: a renumbered citation still matches a lock entry of the same page and file.
  const prefix = `${record.written}:`;
  for (const [key, entries] of Object.entries(pageLock)) {
    if (!key.startsWith(prefix) || !Array.isArray(entries)) continue;
    if (entries.some((entry) => entry && entry.text === sig.text && entry.sha === sig.sha)) return true;
  }
  return false;
}

/** Every citation the gate scans, with what git history says about it. See the file header. */
export function healCitations(options = {}) {
  const root = path.resolve(options.root ?? DEFAULT_ROOT);
  const inside = spawnSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
  if (inside.status !== 0 || inside.stdout.trim() !== "true") throw new UsageError(`${root} is not inside a git work tree; heal-citations reads git history`);
  const files = selectFiles(root, options.paths);
  const tree = createTree(root);
  const citationLock = readCitationLock(root, defaultCitationLock(root));
  const tracked = new Set(files.length > 0 ? git(root, ["ls-files", "-z", "--", ...files]).split("\0").filter(Boolean) : []);

  const records = [];
  for (const file of files) {
    const scan = scanMarkdown(readFileSync(path.join(root, file), "utf8"));
    const blame = tracked.has(file) ? blamePage(root, file) : [];
    proseLines(scan).forEach((line, index) => {
      if (line === null) return;
      for (const citation of extractCitations(line)) {
        const record = {
          file,
          line: index + 1,
          column: citation.column,
          citation: citation.raw,
          written: citation.path,
          start: citation.start,
          end: citation.end,
          commit: blame[index] ?? null
        };
        const where = repoRelative(citation.path);
        if (where.error) Object.assign(record, { status: "file-missing", reason: `the path ${where.error}` });
        else if (!tree.exists(where.path) || !tree.isFile(where.path)) {
          Object.assign(record, { path: where.path, status: "file-missing", reason: tree.exists(where.path) ? "the path is a directory" : "no such file in the working tree" });
        } else record.path = where.path;
        records.push(record);
      }
    });
  }

  // The cited files at each blamed commit, and the diff from each distinct blob to the working tree.
  const pending = records.filter((record) => !record.status && record.commit);
  const pairs = [...new Set(pending.map((record) => `${record.commit}:./${record.path}`))];
  const pairOid = new Map(blobIds(root, pairs).map((oid, index) => [pairs[index], oid]));
  const paths = [...new Set(pending.map((record) => record.path))];
  const worktreeOid = new Map(
    paths.length > 0 ? git(root, ["hash-object", "--stdin-paths"], { input: `${paths.join("\n")}\n` }).trim().split("\n").map((oid, index) => [paths[index], oid]) : []
  );
  const needBlob = new Set();
  for (const record of pending) {
    const oid = pairOid.get(`${record.commit}:./${record.path}`);
    if (oid && oid !== worktreeOid.get(record.path)) needBlob.add(oid);
  }
  const contents = blobContents(root, [...needBlob]);
  const hunksFor = new Map();
  const scratch = needBlob.size > 0 ? mkdtempSync(path.join(tmpdir(), "heal-citations-")) : null;
  try {
    for (const record of records) {
      if (record.status) continue;
      if (!record.commit) {
        Object.assign(record, { status: "unchanged", via: "uncommitted", newStart: record.start, newEnd: record.end });
        continue;
      }
      const oid = pairOid.get(`${record.commit}:./${record.path}`);
      if (!oid) {
        Object.assign(record, { status: "unresolved", reason: `\`${record.path}\` does not exist at ${record.commit.slice(0, 12)}, the commit that last changed this page line` });
        continue;
      }
      const newLines = tree.lines(record.path);
      let oldLines = newLines;
      let hunks = [];
      if (oid !== worktreeOid.get(record.path)) {
        oldLines = toLines(contents.get(oid));
        const key = `${oid}\0${record.path}`;
        if (!hunksFor.has(key)) {
          const blobFile = path.join(scratch, oid);
          writeFileSync(blobFile, contents.get(oid));
          const diff = git(root, ["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-cr-at-eol", "-U0", "--", blobFile, record.path], {
            okStatuses: [0, 1]
          });
          hunksFor.set(key, parseHunks(diff));
        }
        hunks = hunksFor.get(key);
      }
      const translated = translateRange({ oldLines, newLines, hunks, start: record.start, end: record.end });
      if (translated.status === "unresolved" && matchesCitationLock(citationLock, record, newLines)) {
        Object.assign(record, { status: "unchanged", via: "citation-lock", newStart: record.start, newEnd: record.end, contentChanged: false });
      } else {
        Object.assign(record, translated);
      }
    }
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
  for (const record of records) {
    if (record.status === "moved") {
      record.replacement = formatCitation(record.written, record.newStart, record.newEnd, /:\d+-\d+$/.test(record.citation));
    }
  }

  const fixed = options.fix ? applyFixes(root, records) : undefined;
  const counts = Object.fromEntries(STATUSES.map((status) => [status, records.filter((record) => record.status === status).length]));
  const moved = records.filter((record) => record.status === "moved");
  const summary = {
    ...counts,
    movedViaDiff: moved.filter((record) => record.via === "diff").length,
    movedViaSearch: moved.filter((record) => record.via === "search").length,
    rangeEndGuessed: records.filter((record) => record.rangeEndGuessed).length,
    unchangedButContentChanged: records.filter((record) => record.status === "unchanged" && record.contentChanged).length,
    uncommittedPageLines: records.filter((record) => record.via === "uncommitted").length
  };
  const outstanding = counts.unresolved + counts["file-missing"] + (options.fix ? moved.length - fixed.citations : moved.length);
  return { ok: outstanding === 0, root, checkedFiles: files, citations: records.length, summary, fixed, records };
}

/** Rewrite moved citations in their pages, right to left on each line. */
function applyFixes(root, records) {
  const byFile = new Map();
  for (const record of records) {
    if (record.status !== "moved") continue;
    if (!byFile.has(record.file)) byFile.set(record.file, []);
    byFile.get(record.file).push(record);
  }
  let citations = 0;
  const files = [];
  for (const [file, moved] of byFile) {
    const absolute = path.join(root, file);
    const lines = readFileSync(absolute, "utf8").split("\n");
    let changed = 0;
    moved.sort((left, right) => left.line - right.line || right.column - left.column);
    for (const record of moved) {
      const text = lines[record.line - 1];
      if (text === undefined || text.slice(record.column, record.column + record.citation.length) !== record.citation) {
        record.fixError = "the page line no longer holds this citation at that column; not rewritten";
        continue;
      }
      lines[record.line - 1] = text.slice(0, record.column) + record.replacement + text.slice(record.column + record.citation.length);
      record.fixed = true;
      changed += 1;
    }
    if (changed > 0) {
      writeFileSync(absolute, lines.join("\n"));
      files.push({ file, citations: changed });
      citations += changed;
    }
  }
  return { citations, files };
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

function describe(record) {
  const from = record.commit ? ` [page line from ${record.commit.slice(0, 12)}]` : "";
  if (record.status === "moved") {
    const notes = [record.via === "search" ? "found by text search" : "via diff"];
    if (record.rangeEndGuessed) notes.push("range end guessed: check it");
    if (record.contentChanged) notes.push("cited text also changed");
    if (record.fixError) notes.push(record.fixError);
    return `${record.citation} -> ${record.replacement}  (${notes.join("; ")})${from}`;
  }
  if (record.status === "unchanged") return `${record.citation}  (unchanged, but the cited lines were edited since)${from}`;
  return `${record.citation}  ${record.reason}${record.status === "file-missing" ? "" : from}`;
}

export function formatHealReport(result, { verbose = false } = {}) {
  const { summary } = result;
  const out = [
    `heal-citations: ${result.checkedFiles.length} pages, ${result.citations} citations${result.fixed ? "" : " (read-only; --fix rewrites moved citations)"}`,
    `  unchanged     ${String(summary.unchanged).padStart(5)}  (${summary.uncommittedPageLines} on uncommitted page lines; ${summary.unchangedButContentChanged} with cited lines edited in place)`,
    `  moved         ${String(summary.moved).padStart(5)}  (${summary.movedViaDiff} via diff, ${summary.movedViaSearch} via text search; ${summary.rangeEndGuessed} range ends guessed)`,
    `  unresolved    ${String(summary.unresolved).padStart(5)}`,
    `  file-missing  ${String(summary["file-missing"]).padStart(5)}`
  ];
  if (result.fixed) out.push(`--fix: rewrote ${result.fixed.citations} citation(s) in ${result.fixed.files.length} page(s)`);
  const sections = [
    ["moved", (record) => record.status === "moved"],
    ["unresolved", (record) => record.status === "unresolved"],
    ["file-missing", (record) => record.status === "file-missing"],
    ...(verbose ? [["unchanged, cited lines edited in place", (record) => record.status === "unchanged" && record.contentChanged]] : [])
  ];
  for (const [title, keep] of sections) {
    const shown = result.records.filter(keep);
    if (shown.length === 0) continue;
    out.push("", `${title}:`);
    for (const record of shown) out.push(`  ${record.file}:${record.line}  ${describe(record)}`);
  }
  out.push("", result.ok ? "OK: nothing to heal." : "Citations need attention (see above).");
  return out.join("\n");
}

const USAGE = `usage: node scripts/docs/heal-citations.mjs [--fix] [--json] [--verbose] [--paths <p>[,<p>...]] [--root <dir>]`;

export function parseHealArgs(argv) {
  const options = { paths: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--fix") options.fix = true;
    else if (argument === "--json") options.json = true;
    else if (argument === "--verbose") options.verbose = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--paths" || argument === "--root") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${argument} needs a value`);
      if (argument === "--paths") options.paths.push(...value.split(",").filter(Boolean));
      else options.root = value;
      index += 1;
    } else throw new Error(`unknown argument: ${argument}`);
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseHealArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let result;
  try {
    result = healCitations(options);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatHealReport(result, options)}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
