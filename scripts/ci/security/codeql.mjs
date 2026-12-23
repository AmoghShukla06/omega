#!/usr/bin/env node
// CodeQL in parallel jobs with the result of one (security.yml: the `codeql-part` jobs and the `codeql` gate).
//
//   node scripts/ci/security/codeql.mjs config --part <part>                         (step outputs: languages, config)
//   node scripts/ci/security/codeql.mjs extract --codeql <cli> --database <dir>      (build the JavaScript database)
//   node scripts/ci/security/codeql.mjs record --part <part> --codeql <cli> --databases <dir> --sarif <file> --out <dir>
//   node scripts/ci/security/codeql.mjs merge --codeql <cli> --parts <dir> --out <file>
//
// Every part analyses the same commit and all of its files; only the queries are divided. codeql-parts.json lists
// queries for every JavaScript part but the last, `javascript-rest`, which runs the default suite without the listed
// ones. So a query a later bundle adds runs there without an edit. Nothing is trusted from that list: `record` writes
// which queries left a result in the part's database and which ones the bundle's default suite holds, and `merge`
// refuses unless every part is there, for this commit, the parts ran the whole suite with no query twice, and all of
// them read the same lines: on a pull request the action asks GitHub in every part which lines changed, and a part
// that gets no answer scans everything.
//
// `extract` exists because CodeQL reads TypeScript on one thread, whatever `threads` says. It runs CodeQL's own
// extractor once per directory group at the same time and joins what they wrote. The last process takes every path the
// others were not given, so a new directory is always read.
// Exit 0 done; 1 a part, a query or a file is missing or differs; 2 usage.
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";

const SELF = fileURLToPath(import.meta.url);
export const PLAN = JSON.parse(readFileSync(join(dirname(SELF), "codeql-parts.json"), "utf8"));
export const PYTHON = "python";
export const REST = "javascript-rest";

/** The parts, as the workflow's matrix names them. */
export function partNames(plan = PLAN) {
  return [PYTHON, ...Object.keys(plan.queries), REST];
}

/** What `github/codeql-action/init` gets for one part. */
export function configOf(part, plan = PLAN) {
  if (!partNames(plan).includes(part)) throw new Error(`no CodeQL part is named ${part}`);
  const listed = Object.values(plan.queries).flat();
  const filter = plan.queries[part]
    ? { include: { id: plan.queries[part] } }
    : { exclude: { id: listed } };
  return {
    languages: part === PYTHON ? "python" : "javascript-typescript",
    // JSON is YAML, which is what the action reads.
    config: {
      "paths-ignore": plan.pathsIgnore,
      ...(part !== PYTHON && { "query-filters": [filter] }),
    },
  };
}

/** The include and exclude lists of each extractor process; the last one reads all that no other was given. */
export function extractionGroups(groups, exclude, exists = existsSync) {
  const given = groups
    .map((group) => group.filter((path) => exists(path)))
    .filter((g) => g.length > 0);
  return [
    ...given.map((include) => ({ include, exclude })),
    { include: ["."], exclude: [...exclude, ...given.flat()] },
  ];
}

const lines = (text) => (text ?? "").split("\n").filter(Boolean);
const filesUnder = (dir) =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    : [];

/** A file's facts: only how long the extractor took differs between two runs over the same file. */
function facts(path) {
  const bytes = readFileSync(path);
  if (!path.endsWith(".gz")) return bytes.toString("latin1");
  return gunzipSync(bytes)
    .toString("latin1")
    .replace(/^extraction_time\(.*\)\n/gm, "");
}

/** Move the files under `from` to `to`; a file both hold (CodeQL's built-in externs) must say the same in each. */
export function moveInto(from, to) {
  for (const file of filesUnder(from)) {
    const target = join(to, file);
    if (existsSync(target)) {
      if (facts(target) !== facts(join(from, file)))
        throw new Error(`two extractors disagree about ${file}`);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    renameSync(join(from, file), target);
  }
}

// Runs under `codeql database trace-command`, which sets the extractor's variables.
async function extractInside() {
  const env = process.env;
  if (env.LGTM_INDEX_INCLUDE)
    throw new Error("the CodeQL config has `paths:`, which this extraction does not divide");
  const name = (key) => `CODEQL_EXTRACTOR_JAVASCRIPT_${key}`;
  const groups = extractionGroups(PLAN.extraction, lines(env.LGTM_INDEX_EXCLUDE));
  const base = join(env[name("SCRATCH_DIR")], "parallel");
  const kinds = ["TRAP_DIR", "SOURCE_ARCHIVE_DIR", "SCRATCH_DIR"];
  const ram = env.CODEQL_RAM && String(Math.floor(Number(env.CODEQL_RAM) / groups.length));
  const results = await Promise.all(
    groups.map(({ include, exclude }, index) => {
      const own = Object.fromEntries(
        kinds.map((kind) => [name(kind), join(base, String(index), kind)]),
      );
      for (const dir of Object.values(own)) mkdirSync(dir, { recursive: true });
      const child = spawn(join(env[name("ROOT")], "tools", "autobuild.sh"), {
        stdio: "inherit",
        env: {
          ...env,
          ...own,
          ...(ram && { CODEQL_RAM: ram }),
          CODEQL_THREADS: "2",
          LGTM_INDEX_INCLUDE: include.join("\n"),
          LGTM_INDEX_EXCLUDE: exclude.join("\n"),
        },
      });
      return new Promise((done, fail) => {
        child.on("error", fail);
        child.on("exit", (code, signal) => done(code ?? signal));
      });
    }),
  );
  if (results.some((result) => result !== 0))
    throw new Error(`an extractor failed: ${results.join(", ")}`);
  for (const index of groups.keys())
    for (const kind of kinds.slice(0, 2))
      moveInto(join(base, String(index), kind), env[name(kind)]);
  rmSync(base, { recursive: true });
}

function extract({ codeql, database }) {
  const run = (args) => execFileSync(codeql, ["database", ...args], { stdio: "inherit" });
  run(["trace-command", database, "--", process.execPath, SELF, "extract-inside"]);
  const limits = [`--threads=${process.env.CODEQL_THREADS ?? 0}`];
  if (process.env.CODEQL_RAM) limits.push(`--ram=${process.env.CODEQL_RAM}`);
  run(["finalize", "--finalize-dataset", ...limits, database]);
}

/** `codeql/<pack>/<path>` of a query, from its path in the bundle or that of its result in a database. */
export const queryName = (path) =>
  path.replace(/^.*\/qlpacks\/(codeql\/[^/]+)\/[^/]+\//, "$1/").replace(/\.(ql|bqrs)$/, "");

/** Whether an analysis covers only the lines a pull request changed, as the action marks it for GitHub. */
export const onlyChangedLines = ({ runs }) =>
  runs.some(({ properties }) =>
    `${properties?.incrementalMode ?? ""}`.split(",").includes("diff-informed"),
  );

function record({ part, codeql, databases, sarif, out }) {
  if (!partNames().includes(part)) throw new Error(`no CodeQL part is named ${part}`);
  const language = part === PYTHON ? "python" : "javascript";
  const suite = JSON.parse(
    execFileSync(codeql, ["resolve", "queries", "--format=json", `${language}-code-scanning.qls`], {
      encoding: "utf8",
    }),
  );
  const receipt = {
    part,
    language,
    commit: process.env.GITHUB_SHA,
    changedLinesOnly: onlyChangedLines(JSON.parse(readFileSync(sarif, "utf8"))),
    suite: suite.map(queryName).sort(),
    ran: filesUnder(join(databases, language, "results"))
      .filter((file) => file.endsWith(".bqrs"))
      .map(queryName)
      .sort(),
  };
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "receipt.json"), JSON.stringify(receipt, null, 2));
  cpSync(sarif, join(out, "results.sarif"));
  console.log(
    `${part}: ran ${receipt.ran.length} of the ${receipt.suite.length} ${language} queries`,
  );
}

/** What is wrong with the parts' receipts; nothing when together they are one full analysis of `commit`. */
export function problemsOf(receipts, commit, names = partNames()) {
  const problems = [];
  for (const name of names) {
    const found = receipts.filter((receipt) => receipt.part === name).length;
    if (found !== 1) problems.push(`part ${name} has ${found} results, not 1`);
  }
  for (const { part, commit: seen } of receipts) {
    if (!names.includes(part)) problems.push(`${part} is not a part`);
    if (!commit || seen !== commit) problems.push(`part ${part} analysed ${seen}, not ${commit}`);
  }
  if (new Set(receipts.map((receipt) => receipt.changedLinesOnly)).size > 1)
    problems.push(
      "some parts scanned the whole commit and others only the changed lines: rerun all jobs",
    );
  for (const language of ["python", "javascript"]) {
    const own = receipts.filter((receipt) => receipt.language === language);
    const suites = new Set(own.map((receipt) => JSON.stringify(receipt.suite)));
    const suite = new Set(own[0]?.suite);
    if (suites.size !== 1 || suite.size === 0)
      problems.push(`the ${language} parts do not agree on one query suite`);
    const times = new Map();
    for (const query of own.flatMap((receipt) => receipt.ran))
      times.set(query, (times.get(query) ?? 0) + 1);
    for (const query of suite) if (!times.has(query)) problems.push(`${query} did not run`);
    for (const [query, count] of times) {
      if (count > 1) problems.push(`${query} ran in ${count} parts`);
      if (!suite.has(query)) problems.push(`${query} is not in the ${language} suite`);
    }
  }
  return problems;
}

function merge({ codeql, parts, out }) {
  // In name order JavaScript comes first, whose way to count columns the merged analysis has always had.
  const dirs = readdirSync(parts)
    .sort()
    .map((name) => join(parts, name));
  const receipts = dirs.map((dir) => JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8")));
  const problems = problemsOf(receipts, process.env.GITHUB_SHA);
  if (problems.length > 0)
    throw new Error(`the parts are not one full analysis:\n${problems.join("\n")}`);
  const files = dirs.map((dir) => join(dir, "results.sarif"));
  const alerts = (file) =>
    JSON.parse(readFileSync(file, "utf8")).runs.map((run) => run.results.length);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  execFileSync(
    codeql,
    [
      "github",
      "merge-results",
      "--output",
      out,
      ...files.flatMap((file) => ["--sarif", file]),
      "--sarif-merge-runs-from-equal-category",
    ],
    { stdio: "inherit" },
  );
  const [merged, expected] = [
    alerts(out),
    files.flatMap(alerts).reduce((sum, count) => sum + count, 0),
  ];
  if (merged.length !== 1 || merged[0] !== expected)
    throw new Error(`the merge kept ${merged} of ${expected} results`);
  console.log(
    `${receipts.length} parts, ${receipts.flatMap((receipt) => receipt.ran).length} queries, ${expected} results`,
  );
}

function config({ part }) {
  const { languages, config: value } = configOf(part);
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `languages=${languages}\nconfig=${JSON.stringify(value)}\n`,
  );
}

const COMMANDS = {
  config: [config, ["part"]],
  extract: [extract, ["codeql", "database"]],
  "extract-inside": [extractInside, []],
  record: [record, ["part", "codeql", "databases", "sarif", "out"]],
  merge: [merge, ["codeql", "parts", "out"]],
};

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    const [run, names] = COMMANDS[command] ?? [];
    if (!run)
      throw Object.assign(new Error(`usage: codeql.mjs ${Object.keys(COMMANDS).join("|")}`), {
        usage: true,
      });
    const { values } = parseArgs({
      args: rest,
      options: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
    });
    const missing = names.filter((name) => !values[name]);
    if (missing.length > 0)
      throw Object.assign(new Error(`${command} needs --${missing.join(", --")}`), { usage: true });
    await run(values);
  } catch (error) {
    console.error(`codeql.mjs: ${error.message}`);
    process.exitCode = error.usage || error.code?.startsWith?.("ERR_PARSE_ARGS") ? 2 : 1;
  }
}
