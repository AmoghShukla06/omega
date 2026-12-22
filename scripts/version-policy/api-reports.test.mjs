// UP-03 end to end, with the real API Extractor (tools/api-extractor): a fixture package's built
// declarations become reports; a removed export makes the committed report stale and, once updated,
// fails the gate until a Breaking changeset is added; a doc-comment-only edit refreshes the report
// and needs no changeset. Needs `npm ci --ignore-scripts --prefix tools/api-extractor` first; the
// test fails, not skips, without it, so CI cannot pass it vacuously.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { TOOL_DIRECTORY, applyReports, compareReports, updateReports } from "./api-reports.mjs";
import { checkApiChanges } from "./check-api-changes.mjs";
import { REPO_ROOT } from "./lib/policy.mjs";
import { stabilitySummary } from "./stability-summary.mjs";
import { changeset, commit, demoManifest, demoStability, fixtureRepo, git, writeFiles } from "./test-fixtures.mjs";
import { SUMMARY_FIX, SUMMARY_FIX_PAGE, VERSIONING_PAGE, checkVersioningSummary } from "./versioning-page.mjs";

const INDEX_DTS = `import type { Seed } from "./lab.js";
/** Options for {@link createThing}. */
export interface ThingOptions {
    readonly label?: string;
}
export interface Thing {
    readonly id: string;
    run(input: string): Promise<string>;
}
/** Make a thing. */
export declare function createThing(options?: ThingOptions): Thing;
export declare const THING_VERSION: "thing/1";
export declare function seeded(seed: Seed): Thing;
`;
const LAB_DTS = `export type Seed = number;
export declare function tryIdea(seed: Seed): number;
`;

function demoPackage(t) {
  assert.ok(existsSync(path.join(REPO_ROOT, TOOL_DIRECTORY, "node_modules", "@microsoft", "api-extractor")), `API Extractor is not installed: npm ci --ignore-scripts --prefix ${TOOL_DIRECTORY}`);
  const repo = fixtureRepo({
    "tsconfig.base.json": readFileSync(path.join(REPO_ROOT, "tsconfig.base.json"), "utf8"),
    "release/export-stability.json": demoStability(),
    "packages/demo/package.json": demoManifest(),
    "packages/demo/dist/index.d.ts": INDEX_DTS,
    "packages/demo/dist/lab.d.ts": LAB_DTS,
    ".gitignore": "node_modules/\ntools/\n"
  });
  t.after(repo.cleanup);
  mkdirSync(path.join(repo.dir, "node_modules", "@types"), { recursive: true });
  symlinkSync(path.join(REPO_ROOT, "node_modules", "@types", "node"), path.join(repo.dir, "node_modules", "@types", "node"), "dir");
  mkdirSync(path.join(repo.dir, "tools"), { recursive: true });
  symlinkSync(path.join(REPO_ROOT, TOOL_DIRECTORY), path.join(repo.dir, TOOL_DIRECTORY), "dir");
  return repo;
}

test("reports are generated, checked, and gate a removed export end to end", { timeout: 240_000 }, (t) => {
  const repo = demoPackage(t);
  const first = compareReports(repo.dir);
  assert.deepEqual(first.missing.sort(), ["api-reports/demo/index.api.md", "api-reports/demo/lab.api.md"]);
  applyReports(repo.dir, first);
  const report = readFileSync(path.join(repo.dir, "api-reports/demo/index.api.md"), "utf8");
  assert.match(report, /^## API Report File for "@omega\/demo"/);
  assert.match(report, /export function createThing\(options\?: ThingOptions\): Thing;/);
  assert.match(report, /^type Seed = number;$/m, "a type the entry reaches but does not export is in its report (includeForgottenExports)");
  commit(repo.dir, "reports");

  const again = compareReports(repo.dir);
  assert.deepEqual([again.stale, again.missing, again.extra], [[], [], []], "a second run reproduces the committed reports byte for byte");

  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, { "packages/demo/dist/index.d.ts": INDEX_DTS.replace('export declare const THING_VERSION: "thing/1";\n', "") });
  const stale = compareReports(repo.dir);
  assert.deepEqual(stale.stale, ["api-reports/demo/index.api.md"], "--check would fail: the built declarations moved");
  applyReports(repo.dir, stale);
  commit(repo.dir, "drop THING_VERSION");
  const gate = checkApiChanges({ root: repo.dir, base: "main" });
  assert.equal(gate.mode, "compare");
  assert.match(gate.problems.join("\n"), /@omega\/demo: its API reports changed and no changeset added here names it; add one that bumps major .*removed THING_VERSION/);

  writeFiles(repo.dir, { ".changeset/drop-thing-version.md": changeset({ "@omega/demo": "major" }, "Breaking: THING_VERSION is removed.\n\nUpgrade: compare with the string \"thing/1\".") });
  commit(repo.dir, "changeset");
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, []);
});

test("a doc comment on an undocumented export refreshes the report and needs no changeset", { timeout: 240_000 }, (t) => {
  const repo = demoPackage(t);
  applyReports(repo.dir, compareReports(repo.dir));
  commit(repo.dir, "reports");
  git(repo.dir, "checkout", "-q", "-b", "docs");
  writeFiles(repo.dir, { "packages/demo/dist/index.d.ts": INDEX_DTS.replace("export interface Thing {", "/** A thing. */\nexport interface Thing {") });
  const refreshed = compareReports(repo.dir);
  assert.deepEqual(refreshed.stale, ["api-reports/demo/index.api.md"]);
  applyReports(repo.dir, refreshed);
  commit(repo.dir, "document Thing");
  const gate = checkApiChanges({ root: repo.dir, base: "main" });
  assert.deepEqual(gate.findings, []);
  assert.deepEqual(gate.problems, []);
});

test("an entry point without a tier is refused before API Extractor runs", (t) => {
  const repo = demoPackage(t);
  writeFiles(repo.dir, { "release/export-stability.json": demoStability({ ".": "stable" }) });
  assert.throws(() => compareReports(repo.dir), /@omega\/demo: \.\/lab have no tier/);
});

test("missing declarations name the build command", (t) => {
  const repo = demoPackage(t);
  writeFiles(repo.dir, { "packages/demo/dist/lab.d.ts": null });
  assert.throws(() => compareReports(repo.dir), /dist\/lab\.d\.ts not built; run: pnpm --filter @omega\/demo\.\.\. build/);
});

// the versioning page shows `stability-summary.mjs --totals` from the committed reports. The
// fixture gets its own copy of that script (copied, not linked: lib/policy.mjs finds the repository
// root from the file's real path) and a page whose block shows stale counts.
const SUMMARY_MARKER = "<!-- output-of: node scripts/version-policy/stability-summary.mjs --totals -->";
const STALE_SUMMARY = ["stable entry points: @omega/demo", "evolving entry points:", "experimental entry points: 1", "exported names in all reports: 0 stable, 0 evolving, 0 experimental"];

function withVersioningPage(repo, body = STALE_SUMMARY) {
  const scripts = path.join(repo.dir, "scripts", "version-policy");
  cpSync(path.join(REPO_ROOT, "scripts", "version-policy", "lib"), path.join(scripts, "lib"), { recursive: true });
  copyFileSync(path.join(REPO_ROOT, "scripts", "version-policy", "stability-summary.mjs"), path.join(scripts, "stability-summary.mjs"));
  writeFiles(repo.dir, { [VERSIONING_PAGE]: ["# Versioning", "", SUMMARY_MARKER, "```text", ...body, "```", "", "After the summary.", ""].join("\n") });
}

/** The body of the page's summary fence. */
function shownSummary(dir) {
  const lines = readFileSync(path.join(dir, VERSIONING_PAGE), "utf8").split("\n");
  const open = lines.indexOf(SUMMARY_MARKER) + 1;
  assert.equal(lines[open], "```text");
  return lines.slice(open + 1, lines.indexOf("```", open + 1));
}

const exportedLine = (dir) => {
  const { stable, evolving, experimental } = stabilitySummary(dir).totals.exported;
  return `exported names in all reports: ${stable} stable, ${evolving} evolving, ${experimental} experimental`;
};

test("the update step rewrites the versioning page's stability summary when the reports' export counts change", { timeout: 240_000 }, async (t) => {
  const repo = demoPackage(t);
  withVersioningPage(repo);
  const first = await updateReports(repo.dir, compareReports(repo.dir));
  assert.equal(first.rewritten, true, "the stale placeholder counts are replaced");
  const before = shownSummary(repo.dir);
  assert.notDeepEqual(before, STALE_SUMMARY);
  assert.equal(before.at(-1), exportedLine(repo.dir), "the page shows the totals of the reports just written");
  assert.equal(await checkVersioningSummary(repo.dir), null);
  commit(repo.dir, "reports and page");

  const unchanged = await updateReports(repo.dir, compareReports(repo.dir));
  assert.equal(unchanged.rewritten, false, "nothing to rewrite when the reports did not move");

  writeFiles(repo.dir, { "packages/demo/dist/index.d.ts": INDEX_DTS.replace('export declare const THING_VERSION: "thing/1";\n', "") });
  const result = compareReports(repo.dir);
  assert.deepEqual(result.stale, ["api-reports/demo/index.api.md"]);
  const second = await updateReports(repo.dir, result);
  assert.equal(second.rewritten, true);
  const after = shownSummary(repo.dir);
  assert.notDeepEqual(after, before, "one export fewer changes the counts the page shows");
  assert.equal(after.at(-1), exportedLine(repo.dir));
  assert.equal(await checkVersioningSummary(repo.dir), null, "the page and the reports agree in the same step");
});

test("api-reports --check fails, naming the fix command, when the versioning page's summary disagrees with the reports", { timeout: 240_000 }, (t) => {
  const repo = demoPackage(t);
  applyReports(repo.dir, compareReports(repo.dir));
  withVersioningPage(repo);
  commit(repo.dir, "reports, stale page");
  const script = path.join(REPO_ROOT, "scripts", "version-policy", "api-reports.mjs");
  const run = (mode) => spawnSync(process.execPath, [script, mode, "--root", repo.dir], { encoding: "utf8" });

  const check = run("--check");
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stdout, /reports match the built declarations/, "the reports themselves are current");
  assert.ok(check.stdout.includes(`${VERSIONING_PAGE}:`), check.stdout);
  assert.ok(check.stdout.includes(SUMMARY_FIX) && check.stdout.includes(SUMMARY_FIX_PAGE), `the failure names the fix command:\n${check.stdout}`);

  const update = run("--update");
  assert.equal(update.status, 0, update.stderr);
  assert.match(update.stdout, /rewrote the stability summary at docs\/public-docs\/help\/versioning\.md:3/);
  assert.equal(shownSummary(repo.dir).at(-1), exportedLine(repo.dir));
  const again = run("--check");
  assert.equal(again.status, 0, again.stdout + again.stderr);
});
