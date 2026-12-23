import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { mapLine, parseBlamePorcelain, parseHunks, translateRange } from "./heal-citations.mjs";

const healPath = fileURLToPath(new URL("./heal-citations.mjs", import.meta.url));
const checkerPath = fileURLToPath(new URL("../check-public-docs.mjs", import.meta.url));

/** git with no user or system config, so hooks, signing, diff drivers or ignore-revs cannot leak in. */
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "docs-test",
  GIT_AUTHOR_EMAIL: "docs-test@example.com",
  GIT_COMMITTER_NAME: "docs-test",
  GIT_COMMITTER_EMAIL: "docs-test@example.com"
};

const APP = [
  "export function alpha() {", // 1
  '  return "alpha";', // 2
  "}", // 3
  "", // 4
  "export function beta() {", // 5
  '  return "beta";', // 6
  "}", // 7
  "", // 8
  "export function gamma() {", // 9
  '  return "gamma";', // 10
  "}" // 11
];

const PAGE = [
  "# App",
  "",
  "beta is `src/app.ts:5-7` and returns at src/app.ts:6.",
  "gamma starts at `src/app.ts:9`.",
  ""
].join("\n");

function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env: GIT_ENV });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function write(root, relative, content) {
  mkdirSync(dirname(join(root, relative)), { recursive: true });
  writeFileSync(join(root, relative), content);
}

/** A committed repo: src/app.ts plus a public page citing it. */
function repo(t, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "omega-heal-citations-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  git(root, "init", "-q");
  write(root, "src/app.ts", `${APP.join("\n")}\n`);
  write(root, "docs/public-docs/index.md", PAGE);
  for (const [relative, content] of Object.entries(extra)) write(root, relative, content);
  commit(root, "initial");
  return root;
}

function commit(root, message) {
  git(root, "add", "-A");
  git(root, "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", message);
}

function editApp(root, transform) {
  const lines = readFileSync(join(root, "src/app.ts"), "utf8").replace(/\n$/, "").split("\n");
  write(root, "src/app.ts", `${transform(lines).join("\n")}\n`);
}

function heal(root, args = []) {
  const result = spawnSync(process.execPath, [healPath, "--root", root, "--json", ...args], { encoding: "utf8", env: GIT_ENV });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // assertion below shows the output
  }
  assert.ok(json, `heal printed no JSON (exit ${result.status}): ${result.stdout}${result.stderr}`);
  return { status: result.status, json };
}

function check(root, args = []) {
  const result = spawnSync(process.execPath, [checkerPath, "--root", root, "--json", ...args], { encoding: "utf8", env: GIT_ENV });
  return { status: result.status, json: JSON.parse(result.stdout) };
}

/** citation -> "status newCitation" for a compact comparison. */
function outcome(json) {
  return Object.fromEntries(json.records.map((record) => [record.citation, `${record.status}${record.replacement ? ` ${record.replacement}` : ""}`]));
}

// Pure pieces -----------------------------------------------------------------------------------

test("parseHunks + mapLine: a -U0 pure insertion names the line before it (the classic off-by-one)", () => {
  const insertion = parseHunks("@@ -5,0 +6,3 @@\n+a\n+b\n+c\n");
  assert.deepEqual(insertion, [{ oldStart: 5, oldCount: 0, newStart: 6, newCount: 3 }]);
  assert.deepEqual(mapLine(insertion, 5), { line: 5, clean: true }, "the line directly above an insertion stays put");
  assert.deepEqual(mapLine(insertion, 6), { line: 9, clean: true }, "the line directly below an insertion moves down");
  const atTop = parseHunks("@@ -0,0 +1,2 @@\n");
  assert.deepEqual(mapLine(atTop, 1), { line: 3, clean: true });
  const deletion = parseHunks("@@ -3,2 +2,0 @@\n");
  assert.deepEqual(mapLine(deletion, 2), { line: 2, clean: true });
  assert.equal(mapLine(deletion, 3).clean, false, "a deleted line is not clean");
  assert.deepEqual(mapLine(deletion, 5), { line: 3, clean: true });
  const replaced = parseHunks("@@ -4 +4,2 @@\n");
  assert.deepEqual(replaced, [{ oldStart: 4, oldCount: 1, newStart: 4, newCount: 2 }], "a missing count means 1");
  assert.equal(mapLine(replaced, 4).clean, false);
  assert.deepEqual(mapLine(replaced, 5), { line: 6, clean: true });
});

test("parseBlamePorcelain maps page lines to commits and uncommitted lines to null", () => {
  const sha = "a".repeat(40);
  const text = [`${sha} 1 1 2`, "author x", "\tline one", `${sha} 2 2`, "\tline two", `${"0".repeat(40)} 3 3 1`, "\tnew line", ""].join("\n");
  assert.deepEqual(parseBlamePorcelain(text), [sha, sha, null]);
});

test("translateRange refuses a generic first line instead of guessing", () => {
  const result = translateRange({ oldLines: ["a", "}", "b"], newLines: ["x", "}", "a", "}", "b"], hunks: parseHunks("@@ -2 +2,3 @@\n"), start: 2, end: 2 });
  assert.equal(result.status, "unresolved");
  assert.match(result.reason, /too generic/);
});

// Against a real git repository ------------------------------------------------------------------

test("heal: an insertion above the cited code moves every citation down, read-only without --fix", (t) => {
  const root = repo(t);
  editApp(root, (lines) => ["// header one", "// header two", ...lines]);
  const pageBefore = readFileSync(join(root, "docs/public-docs/index.md"), "utf8");
  const statusBefore = git(root, "status", "--porcelain");
  const result = heal(root);
  assert.equal(result.status, 1, "moved citations are outstanding without --fix");
  assert.deepEqual(outcome(result.json), {
    "src/app.ts:5-7": "moved src/app.ts:7-9",
    "src/app.ts:6": "moved src/app.ts:8",
    "src/app.ts:9": "moved src/app.ts:11"
  });
  assert.deepEqual(result.json.summary, {
    unchanged: 0,
    moved: 3,
    unresolved: 0,
    "file-missing": 0,
    movedViaDiff: 3,
    movedViaSearch: 0,
    rangeEndGuessed: 0,
    unchangedButContentChanged: 0,
    uncommittedPageLines: 0
  });
  assert.equal(readFileSync(join(root, "docs/public-docs/index.md"), "utf8"), pageBefore, "no --fix, no write");
  assert.equal(git(root, "status", "--porcelain"), statusBefore, "no --fix, nothing staged or created");

  const fixed = heal(root, ["--fix"]);
  assert.equal(fixed.status, 0);
  assert.deepEqual(fixed.json.fixed, { citations: 3, files: [{ file: "docs/public-docs/index.md", citations: 3 }] });
  assert.equal(
    readFileSync(join(root, "docs/public-docs/index.md"), "utf8"),
    PAGE.replace("src/app.ts:5-7", "src/app.ts:7-9").replace("src/app.ts:6.", "src/app.ts:8.").replace("src/app.ts:9", "src/app.ts:11")
  );
  commit(root, "healed");
  const again = heal(root);
  assert.equal(again.status, 0);
  assert.deepEqual(Object.values(outcome(again.json)), ["unchanged", "unchanged", "unchanged"]);
});

test("heal: a committed deletion above the cited code moves the citations up", (t) => {
  const root = repo(t);
  editApp(root, (lines) => lines.slice(4));
  commit(root, "drop alpha");
  const result = heal(root);
  assert.deepEqual(outcome(result.json), {
    "src/app.ts:5-7": "moved src/app.ts:1-3",
    "src/app.ts:6": "moved src/app.ts:2",
    "src/app.ts:9": "moved src/app.ts:5"
  });
  assert.ok(result.json.records.every((record) => record.commit && record.via === "diff"));
});

test("heal: a line inserted directly after a cited line leaves it; directly before moves it; inside a range grows it", (t) => {
  const root = repo(t);
  editApp(root, (lines) => [...lines.slice(0, 5), "  // between beta's opening line and its return", ...lines.slice(5, 9), "  // after gamma's opening line", ...lines.slice(9)]);
  const result = heal(root);
  assert.deepEqual(outcome(result.json), {
    "src/app.ts:5-7": "moved src/app.ts:5-8",
    "src/app.ts:6": "moved src/app.ts:7",
    "src/app.ts:9": "moved src/app.ts:10"
  });
  const range = result.json.records.find((record) => record.citation === "src/app.ts:5-7");
  assert.equal(range.contentChanged, true);
  const after = repo(t);
  editApp(after, (lines) => [...lines.slice(0, 9), "  // directly after line 9", ...lines.slice(9)]);
  assert.equal(outcome(heal(after).json)["src/app.ts:9"], "unchanged");
});

test("heal: code moved as a block is found by text search", (t) => {
  const root = repo(t);
  editApp(root, (lines) => [...lines.slice(8), "", ...lines.slice(0, 7)]);
  const result = heal(root);
  const gamma = result.json.records.find((record) => record.citation === "src/app.ts:9");
  assert.equal(gamma.status, "moved");
  assert.equal(gamma.replacement, "src/app.ts:1");
  assert.equal(gamma.via, "search");
});

test("heal: removed code is UNRESOLVED, never guessed", (t) => {
  const root = repo(t);
  editApp(root, (lines) => [...lines.slice(0, 4), ...lines.slice(8)]);
  const pageBefore = readFileSync(join(root, "docs/public-docs/index.md"), "utf8");
  const result = heal(root, ["--fix"]);
  assert.equal(result.status, 1);
  const byCitation = Object.fromEntries(result.json.records.map((record) => [record.citation, record]));
  assert.equal(byCitation["src/app.ts:5-7"].status, "unresolved");
  assert.match(byCitation["src/app.ts:5-7"].reason, /"export function beta\(\) \{" is no longer in the file/);
  assert.equal(byCitation["src/app.ts:6"].status, "unresolved");
  assert.equal(byCitation["src/app.ts:9"].replacement, "src/app.ts:5");
  assert.equal(
    readFileSync(join(root, "docs/public-docs/index.md"), "utf8"),
    pageBefore.replace("src/app.ts:9", "src/app.ts:5"),
    "--fix rewrote the moved citation and left the unresolved ones alone"
  );
});

test("heal: a page line not committed yet is unchanged; a missing file is file-missing", (t) => {
  const root = repo(t);
  editApp(root, (lines) => ["// one more line", ...lines]);
  write(root, "docs/public-docs/index.md", `${PAGE}New, uncommitted: src/app.ts:10 and src/gone.ts:3.\n`);
  const result = heal(root);
  const byCitation = Object.fromEntries(result.json.records.map((record) => [record.citation, record]));
  assert.equal(byCitation["src/app.ts:10"].status, "unchanged");
  assert.equal(byCitation["src/app.ts:10"].via, "uncommitted");
  assert.equal(byCitation["src/app.ts:9"].replacement, "src/app.ts:10", "committed lines on the same page still heal");
  assert.equal(byCitation["src/gone.ts:3"].status, "file-missing");
});

test("heal: outside a git work tree is a usage error", (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-heal-nogit-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  write(root, "docs/public-docs/index.md", PAGE);
  const result = spawnSync(process.execPath, [healPath, "--root", root], { encoding: "utf8", env: { ...GIT_ENV, GIT_CEILING_DIRECTORIES: dirname(root) } });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /not inside a git work tree/);
});

// Heal and the citation lock together ----------------------------------------------------------

test("lock: an insertion in the cited file fails citation-lock, heal --fix makes it pass, --update-lock renames", (t) => {
  const root = repo(t);
  const locked = check(root, ["--update-lock", "--only", "citation-lock"]);
  assert.equal(locked.status, 0, JSON.stringify(locked.json.violations));
  commit(root, "lock");

  editApp(root, (lines) => ["// a new first line", ...lines]);
  const broken = check(root, ["--only", "citation-lock"]);
  assert.equal(broken.status, 1);
  assert.deepEqual(broken.json.violations.map((violation) => violation.code), ["citation-lock-changed", "citation-lock-changed", "citation-lock-changed"]);
  const gamma = broken.json.violations.find((violation) => violation.detail.citation === "src/app.ts:9");
  assert.equal(gamma.detail.suggestion, "src/app.ts:10");
  assert.match(gamma.message, /line 9 now reads ""; the locked text is now at `src\/app\.ts:10`/);

  assert.equal(heal(root, ["--fix"]).status, 0);
  const healed = check(root, ["--only", "citation-lock"]);
  assert.equal(healed.status, 0, JSON.stringify(healed.json.violations));
  assert.equal(healed.json.citationLock.renumbered.length, 3);

  assert.equal(check(root, ["--update-lock", "--only", "citation-lock"]).status, 0);
  const renamed = check(root, ["--only", "citation-lock"]);
  assert.equal(renamed.status, 0);
  assert.equal(renamed.json.citationLock.renumbered.length, 0);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(root, "docs/citations.lock.json"), "utf8")).docs["docs/public-docs/index.md"]), [
    "src/app.ts:10",
    "src/app.ts:6-8",
    "src/app.ts:7"
  ]);
});

test("lock: heal --fix that shifts adjacent citations onto each other's old numbers still passes the lock", (t) => {
  const root = repo(t, { "docs/public-docs/index.md": "# App\n\nbeta opens at src/app.ts:5 and returns at src/app.ts:6.\n" });
  assert.equal(check(root, ["--update-lock", "--only", "citation-lock"]).status, 0);
  commit(root, "lock");
  editApp(root, (lines) => ["// a new first line", ...lines]);
  assert.equal(check(root, ["--only", "citation-lock"]).status, 1);
  assert.deepEqual(outcome(heal(root, ["--fix"]).json), { "src/app.ts:5": "moved src/app.ts:6", "src/app.ts:6": "moved src/app.ts:7" });
  const healed = check(root, ["--only", "citation-lock"]);
  assert.equal(healed.status, 0, JSON.stringify(healed.json.violations));
  assert.equal(healed.json.citationLock.renumbered.length, 2);
});

test("lock: an in-place first-line edit stays unresolved until re-locked, then heals clean until edited again", (t) => {
  const root = repo(t);
  assert.equal(check(root, ["--update-lock", "--only", "citation-lock"]).status, 0);
  commit(root, "lock");

  // Edit the first cited line of beta() in place without touching the page.
  editApp(root, (lines) => lines.map((line, i) => (i === 4 ? "export function beta(flag = false) {" : line)));
  commit(root, "edit beta signature in place");

  // Before re-locking, heal-citations must still flag it unresolved (exit 1).
  const beforeLock = heal(root);
  assert.equal(beforeLock.status, 1);
  assert.equal(outcome(beforeLock.json)["src/app.ts:5-7"], "unresolved");

  // Once a human verifies the claim and re-records the citation lock, heal-citations recognizes it as locked.
  assert.equal(check(root, ["--update-lock", "--only", "citation-lock"]).status, 0);
  commit(root, "re-lock after reviewing beta signature");
  const afterLock = heal(root);
  assert.equal(afterLock.status, 0);
  assert.equal(outcome(afterLock.json)["src/app.ts:5-7"], "unchanged");
  assert.equal(afterLock.json.records.find((r) => r.citation === "src/app.ts:5-7").via, "citation-lock");

  // A subsequent edit to that line after the lock must go back to unresolved.
  editApp(root, (lines) => lines.map((line, i) => (i === 4 ? "export function beta(flag = true, mode = 1) {" : line)));
  const driftedAgain = heal(root);
  assert.equal(driftedAgain.status, 1);
  assert.equal(outcome(driftedAgain.json)["src/app.ts:5-7"], "unresolved");
});

test("lock: a renumbered lock entry on the same page and file satisfies heal-citations when text and sha match", (t) => {
  const root = repo(t);
  assert.equal(check(root, ["--update-lock", "--only", "citation-lock"]).status, 0);
  commit(root, "lock");

  // Edit beta() in place, shift it down by 2 lines, re-lock at 7-9, then shift back to 5-7 without rewriting the lock key.
  editApp(root, (lines) => ["// a", "// b", ...lines.map((line, i) => (i === 4 ? "export function beta(v = 1) {" : line))]);
  write(root, "docs/public-docs/index.md", PAGE.replace("src/app.ts:5-7", "src/app.ts:7-9").replace("src/app.ts:6.", "src/app.ts:8.").replace("src/app.ts:9", "src/app.ts:11"));
  assert.equal(check(root, ["--update-lock", "--only", "citation-lock"]).status, 0);
  commit(root, "relock at shifted lines");

  // Now shift code back up by 2 lines and update page back to original lines while keeping the lock shard under 7-9.
  editApp(root, (lines) => lines.slice(2));
  write(root, "docs/public-docs/index.md", PAGE);
  commit(root, "repoint page while preserving existing lock shard");

  // Even when a second commit shifts blame, the renumbered lock entry still matches the exact current text and sha.
  assert.equal(check(root, ["--only", "citation-lock"]).status, 0);
  assert.equal(heal(root).status, 0);
});
