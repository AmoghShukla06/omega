#!/usr/bin/env node
/**
 * Run and type-check the docs snippets under examples/docs/.
 *
 * A docs snippet is a TypeScript file `examples/docs/<area>/<slug>.ts` that exports
 * `async function main()`. A page shows a line range of it through an `include` marker. A test in
 * the same directory (usually `<slug>.test.ts`) imports it, runs it with no API key and no network,
 * and asserts what it did.
 *
 *     node scripts/docs/run-snippets.mjs                  # run every examples/docs/**\/*.test.ts (exit 1 on any failure)
 *     node scripts/docs/run-snippets.mjs --only get-started
 *     node scripts/docs/run-snippets.mjs --jobs 2 --verbose
 *     node scripts/docs/run-snippets.mjs --shard 2/5     # one CI job's part of the test files; the parts together run them all
 *     node scripts/docs/run-snippets.mjs --results snippets.json   # also write one result per test file
 *     node scripts/docs/run-snippets.mjs --list           # the snippet -> test map as JSON (for the include-tested gate)
 *     node scripts/docs/run-snippets.mjs --typecheck      # tsc --noEmit over examples/docs (blocking), and the
 *                                                         # cookbook checkJs error count (report only)
 *     node scripts/docs/run-snippets.mjs --typecheck --report docs-typecheck.json
 *
 * Each test file runs as `node --import tsx --import examples/docs/_shared/preload.ts --test <file>`
 * from the repo root. The preload resolves the workspace packages the root does not link (such as
 * `@omega/sdk`) and blocks every non-loopback connection. Model API keys are removed from the
 * child's environment, so a test that passes here passes on a fork PR with no secrets.
 *
 * Nothing is skipped silently. These all FAIL: a snippet that no test in its directory imports, a
 * test file that runs no test, a JavaScript file where a snippet belongs, and a `paths` entry in
 * examples/docs/tsconfig.json that is missing or stale. Files under `migrate/<framework>/before/`
 * (and the migration template's `before/`) show another framework's code for comparison; they are
 * neither run nor type-checked.
 *
 * `--results <file>` writes `[{ file, runner, pass, durationMs, reason? }]`: one entry per test file
 * run (repo-relative, the test path a page's "Tested" chip names), one per FAIL line for a problem,
 * and, on a full run of examples/docs, one for this runner itself. It is written before the exit, on
 * a failing run too. scripts/docs/evidence/collect.mjs merges these files into docs-evidence.json.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, cpus } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expectedTsconfigPaths } from "../../examples/docs/_shared/workspace-resolve.mjs";
import { parseShard, shardOf } from "../lib/shard.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_DIR = join(REPO, "examples/docs");
const PRELOAD = pathToFileURL(join(DEFAULT_DIR, "_shared/preload.ts")).href;
const TIMEOUT_MS = 120_000;
const INFRA_DIRS = new Set(["_shared", "_fixtures"]);
/** A test file that calls a real model or service (`*.live.test.ts`, `_shared/live-model.ts`) or a real Docker daemon (`*.docker.test.ts`), opt-in through its environment. */
const LIVE_TEST = /\.(?:live|docker)\.test\.ts$/;
const COMPARISON_ONLY = [/^migrate\/[^/]+\/before\//, /^_templates\/migration\/before\//];
const SECRET_ENV = /(_API_KEY|_API_TOKEN|_ACCESS_TOKEN)$/;
const EXTRA_SECRET_ENV = [
  "OMEGA_VERTEX_CREDS", "GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_LIVE_VERTEX", "OMEGA_LIVE_SPEND_LOG",
  // The bedrock: route signs with these, so a developer's own AWS keys must not make a test pass.
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "AWS_PROFILE",
  // With both Future AGI keys set every run is traced to Future AGI; FI_API_KEY already matches SECRET_ENV.
  "FI_SECRET_KEY"
];

const posix = (path) => path.split("\\").join("/");

/** A path as --results records it: repo-relative, or absolute for a --dir outside the repository. */
function resultPath(path) {
  const inRepo = posix(relative(REPO, path));
  return inRepo.startsWith("../") || isAbsolute(inRepo) ? posix(resolve(path)) : inRepo;
}

function writeResults(file, entries) {
  if (file === undefined) return;
  const target = resolve(file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(entries, null, 2)}\n`);
}

function walk(dir, root = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, root, out);
    else if (entry.isFile()) out.push(posix(relative(root, full)));
  }
  return out;
}

/** Does `testSource` import `./<stem>.ts` (or `.js`)? */
function importsSibling(testSource, stem) {
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`["']\\./${escaped}\\.(?:ts|js)["']`).test(testSource);
}

/**
 * Classify every file under `dir` (paths relative to it).
 *
 * Returns `{ tests, snippets: { [file]: testsThatImportIt }, comparisonOnly, problems }`. A snippet is
 * a `.ts` file outside `_shared/` and `_fixtures/` that is not a test; it is covered when a test in
 * its own directory imports it.
 */
export function discover(dir = DEFAULT_DIR) {
  const files = existsSync(dir) ? walk(dir) : [];
  const comparisonOnly = files.filter((file) => COMPARISON_ONLY.some((pattern) => pattern.test(file)));
  const live = files.filter((file) => !comparisonOnly.includes(file));
  const infra = (file) => INFRA_DIRS.has(file.split("/")[0]);
  const tests = live.filter((file) => file.endsWith(".test.ts"));
  const problems = [];
  const snippets = {};
  for (const file of live) {
    if (infra(file)) continue;
    if (/\.(?:js|mjs|cjs|jsx|tsx|mts|cts)$/.test(file)) {
      problems.push({ file, why: "is not a .ts file; docs snippets and their tests are TypeScript" });
      continue;
    }
    if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.endsWith(".d.ts")) continue;
    const folder = dirname(file);
    const stem = basename(file, ".ts");
    const siblings = tests.filter((test) => dirname(test) === folder);
    const covering = siblings.filter((test) => importsSibling(readFileSync(join(dir, test), "utf8"), stem));
    snippets[file] = covering;
    if (covering.length === 0) {
      problems.push({ file, why: `is not imported by any test in ${folder === "." ? "its directory" : `${folder}/`} (add ${stem}.test.ts), so CI never runs it` });
    }
  }
  return { tests, snippets, comparisonOnly, problems };
}

/**
 * Problems with the `paths` block of a tsconfig: every export of every package the repo root does not
 * link must map to its `.d.ts`, and nothing else may be listed.
 */
export function pathsProblems(tsconfigPath = join(DEFAULT_DIR, "tsconfig.json")) {
  if (!existsSync(tsconfigPath)) return [{ file: posix(relative(REPO, tsconfigPath)), why: "is missing" }];
  const actual = JSON.parse(readFileSync(tsconfigPath, "utf8")).compilerOptions?.paths ?? {};
  const expected = expectedTsconfigPaths(REPO, dirname(tsconfigPath));
  const file = basename(tsconfigPath);
  const problems = [];
  for (const [specifier, target] of Object.entries(expected)) {
    if (JSON.stringify(actual[specifier]) !== JSON.stringify(target)) {
      problems.push({ file, why: `paths must map "${specifier}" to ${JSON.stringify(target)} (the package's exports say so)` });
    }
  }
  for (const specifier of Object.keys(actual)) {
    if (!(specifier in expected)) {
      problems.push({ file, why: `paths has "${specifier}", which is linked at the repo root or no longer exported; remove it` });
    }
  }
  return problems;
}

/** The tsconfig check applies to examples/docs itself, not to a --dir used by the runner's own tests. */
const configProblems = (dir) => (resolve(dir) === DEFAULT_DIR ? pathsProblems() : []);

function childEnv() {
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  for (const key of Object.keys(env)) {
    if (SECRET_ENV.test(key) || EXTRA_SECRET_ENV.includes(key)) delete env[key];
  }
  delete env.FORCE_COLOR; // node --test's summary must stay parseable
  delete env.NODE_TEST_CONTEXT; // set inside a node --test child; it would make ours report to it, not to us
  return env;
}

function spawnNode(argv, { timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const child = spawn(process.execPath, argv, { cwd: REPO, env: childEnv(), timeout, killSignal: "SIGKILL" });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code, signal) => resolveRun({ code, signal, out, err, ms: Date.now() - started }));
    child.on("error", (e) => resolveRun({ code: -1, signal: null, out, err: String(e), ms: Date.now() - started }));
  });
}

/** The counts from node --test's spec summary (`ℹ tests 3` …), or null when it printed none. */
function testCounts(out) {
  const read = (label) => {
    const match = new RegExp(`^ℹ ${label} (\\d+)$`, "m").exec(out);
    return match ? Number(match[1]) : null;
  };
  const counts = { tests: read("tests"), pass: read("pass"), skipped: read("skipped") ?? 0, todo: read("todo") ?? 0 };
  return counts.tests === null || counts.pass === null ? null : counts;
}

/** Why a test file that exited 0 still proves nothing, or null. node --test reports a file with no tests as one test named after it. */
function emptyRunReason(counts, out, file) {
  const fileOnly = counts.tests === 1 && out.split("\n").some((line) => line.startsWith(`✔ ${file} (`));
  if (counts.tests === 0 || fileOnly) return "the test file defines no tests";
  // A `*.live.test.ts` or `*.docker.test.ts` runs against a real service only when its environment asks for it, and the network
  // guard keeps it skipped here; every one of its tests being skipped is its normal state in this runner.
  if (counts.pass === 0 && LIVE_TEST.test(file) && counts.skipped === counts.tests) return null;
  if (counts.pass === 0) return `none of its ${counts.tests} test(s) ran (all skipped or todo)`;
  return null;
}

function failureSummary(r) {
  if (r.signal === "SIGKILL" && r.ms >= TIMEOUT_MS) return `timed out after ${TIMEOUT_MS / 1000} s`;
  const text = `${r.out}\n${r.err}`;
  const failing = text.split("failing tests:")[1];
  if (failing !== undefined) return failing.trim().split("\n").slice(0, 20).join("\n");
  const first = /(\w*Error[^\n]*)/.exec(text);
  return first ? first[1] : text.trim().split("\n").slice(-3).join(" | ");
}

/** A failure in one line for --results: the failing test and its error, from failureSummary. */
function failureReason(r) {
  const lines = failureSummary(r).split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("test at "));
  return lines.slice(0, 2).join(" | ").slice(0, 300);
}

async function pool(items, jobs, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

async function runTests({ dir, only, shard, jobs, verbose, resultsFile }) {
  const found = discover(dir);
  const located = [
    ...configProblems(dir).map((p) => ({ ...p, path: join(dir, "tsconfig.json") })),
    ...found.problems.map((p) => ({ ...p, path: join(dir, p.file) }))
  ];
  // A problem belongs to no test file, so the first part reports it.
  const problems = shard !== undefined && shard.index > 1 ? [] : located.filter((p) => only === undefined || p.file.includes(only));
  const tests = shardOf(found.tests.filter((file) => only === undefined || file.includes(only)), shard);
  const entries = [];
  const record = (path, pass, durationMs, reason) =>
    entries.push({ file: resultPath(path), runner: "docs:snippets", pass, durationMs, ...(reason ? { reason } : {}) });
  if (tests.length === 0 && problems.length === 0) {
    process.stderr.write(shard !== undefined ? `--shard ${shard.index}/${shard.count} selects no test file.\n` : only !== undefined ? `No docs snippet test path contains "${only}".\n` : `No *.test.ts files under ${relative(REPO, dir) || dir}\n`);
    writeResults(resultsFile, entries);
    return 2;
  }
  process.stdout.write(`docs snippets (keyless: no API key, no network; ${Math.min(jobs, tests.length)} at a time)\n`);
  let failed = 0;
  for (const problem of problems) {
    failed += 1;
    process.stdout.write(`FAIL  ${problem.file}  ${problem.why}\n`);
    record(problem.path, false, 0, `${problem.file} ${problem.why}`);
  }
  const results = await pool(tests, jobs, (file) =>
    spawnNode(["--import", "tsx", "--import", PRELOAD, "--test", "--test-reporter=spec", join(dir, file)]));
  tests.forEach((file, index) => {
    const r = results[index];
    const counts = testCounts(r.out);
    const empty = r.code !== 0 ? null : counts === null ? "could not read node --test's summary (ℹ tests N)" : emptyRunReason(counts, r.out, join(dir, file));
    const ok = r.code === 0 && empty === null;
    if (!ok) failed += 1;
    record(join(dir, file), ok, r.ms, ok ? null : empty ?? failureReason(r));
    process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${file}  (${(r.ms / 1000).toFixed(1)} s)${empty ? `  ${empty}` : ""}\n`);
    if (ok && counts && counts.skipped + counts.todo > 0) {
      process.stdout.write(`        note: ${counts.skipped} skipped and ${counts.todo} todo test(s) did not run\n`);
    }
    if (verbose || (!ok && empty === null)) {
      const shown = verbose ? `${r.out}${r.err}` : failureSummary(r);
      for (const line of shown.trimEnd().split("\n")) process.stdout.write(`        ${line}\n`);
    }
  });
  const snippetCount = Object.keys(found.snippets).length;
  const total = tests.length + problems.length;
  process.stdout.write(`\nsnippets: ${snippetCount} snippet file(s), ${tests.length} test file(s) | pass ${total - failed} | fail ${failed}\n`);
  // The runner's own entry stands for the whole gate, so it is recorded only for a full run of examples/docs. Each part of a
  // sharded run records it, and collect.mjs counts it as failed when any part failed.
  if (only === undefined && resolve(dir) === DEFAULT_DIR) {
    record(fileURLToPath(import.meta.url), failed === 0, entries.reduce((sum, entry) => sum + entry.durationMs, 0));
  }
  writeResults(resultsFile, entries);
  return failed > 0 ? 1 : 0;
}

function tscPath() {
  return createRequire(join(REPO, "package.json")).resolve("typescript/bin/tsc");
}

/** Run tsc on one project; return its diagnostics split into file errors and config errors. */
async function tsc(project) {
  const r = await spawnNode([tscPath(), "-p", project, "--noEmit", "--pretty", "false"], { timeout: 600_000 });
  const lines = `${r.out}${r.err}`.split("\n");
  const fileErrors = lines.filter((line) => /^\S.*\(\d+,\d+\): error TS\d+/.test(line));
  const configErrors = lines.filter((line) => /^error TS\d+/.test(line));
  const crashed = r.code !== 0 && fileErrors.length === 0 && configErrors.length === 0;
  return { r, lines, fileErrors, configErrors, crashed };
}

async function typecheck({ dir, report }) {
  if (resolve(dir) !== DEFAULT_DIR) {
    process.stderr.write("--typecheck checks examples/docs only; it does not take --dir.\n");
    return 2;
  }
  let failed = 0;
  for (const problem of configProblems(dir)) {
    failed += 1;
    process.stdout.write(`FAIL  ${problem.file}  ${problem.why}\n`);
  }

  const snippets = await tsc(join(dir, "tsconfig.json"));
  const snippetErrors = snippets.fileErrors.length + snippets.configErrors.length;
  if (snippetErrors > 0 || snippets.crashed) {
    failed += 1;
    for (const line of snippets.lines.filter((l) => l.trim().length > 0)) process.stdout.write(`        ${line}\n`);
  }
  process.stdout.write(`${snippetErrors === 0 && !snippets.crashed ? "PASS" : "FAIL"}  tsc -p examples/docs/tsconfig.json  (${snippetErrors} error(s), strict)\n`);

  const recipes = readdirSync(join(REPO, "examples/cookbook")).filter((name) => /^\d{2}-/.test(name) && existsSync(join(REPO, "examples/cookbook", name, "index.mjs")));
  const cookbook = await tsc(join(dir, "tsconfig.cookbook.json"));
  const files = new Set(cookbook.fileErrors.map((line) => line.slice(0, line.indexOf("("))));
  const brokenReport = cookbook.configErrors.length > 0 || cookbook.crashed;
  if (brokenReport) {
    failed += 1;
    for (const line of [...cookbook.configErrors, ...(cookbook.crashed ? cookbook.lines.slice(-5) : [])]) process.stdout.write(`        ${line}\n`);
  }
  process.stdout.write(
    `${brokenReport ? "FAIL" : "REPORT"}  cookbook checkJs  ${cookbook.fileErrors.length} error(s) in ${files.size} file(s); ` +
      `${recipes.length} recipes checked (report only: the count does not fail this command)\n`
  );

  if (report !== undefined) {
    const data = {
      snippets: { errors: snippetErrors },
      cookbookCheckJs: { errors: cookbook.fileErrors.length, filesWithErrors: files.size, recipes: recipes.length }
    };
    writeFileSync(resolve(report), `${JSON.stringify(data, null, 2)}\n`);
    process.stdout.write(`wrote ${report}\n`);
  }
  return failed > 0 ? 1 : 0;
}

function option(args, name) {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) {
    process.stderr.write(`${name} needs a value\n`);
    process.exit(2);
  }
  return value;
}

async function main(args) {
  const known = new Set(["--only", "--jobs", "--verbose", "--list", "--typecheck", "--report", "--dir", "--results", "--shard"]);
  const unknown = args.filter((arg, i) => arg.startsWith("--") && !known.has(arg) && !["--only", "--jobs", "--report", "--dir", "--results", "--shard"].includes(args[i - 1]));
  if (unknown.length > 0) {
    process.stderr.write(`Unknown option ${unknown[0]}. Options: ${[...known].join(", ")}\n`);
    return 2;
  }
  const dir = resolve(option(args, "--dir") ?? DEFAULT_DIR);
  const results = option(args, "--results");
  if (results !== undefined && (args.includes("--list") || args.includes("--typecheck"))) {
    process.stderr.write("--results records test runs; --list prints JSON already, and --typecheck writes --report\n");
    return 2;
  }
  if (args.includes("--list")) {
    const found = discover(dir);
    process.stdout.write(`${JSON.stringify({ ...found, problems: [...configProblems(dir), ...found.problems] }, null, 2)}\n`);
    return 0;
  }
  if (args.includes("--typecheck")) return typecheck({ dir, report: option(args, "--report") });
  const jobsArg = option(args, "--jobs");
  const jobs = jobsArg !== undefined ? Number(jobsArg) : Math.max(1, Math.min(4, (availableParallelism?.() ?? cpus().length) - 1));
  if (!Number.isInteger(jobs) || jobs < 1) {
    process.stderr.write("--jobs needs a whole number of 1 or more\n");
    return 2;
  }
  const shardArg = option(args, "--shard");
  let shard;
  try {
    shard = shardArg === undefined ? undefined : parseShard(shardArg);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  return runTests({ dir, only: option(args, "--only"), shard, jobs, verbose: args.includes("--verbose"), resultsFile: results });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
