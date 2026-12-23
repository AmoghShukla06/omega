// CodeQL over parallel jobs (codeql.mjs, codeql-parts.json, security.yml's codeql-part and codeql): together the parts
// run the bundle's whole default suite once over every file, and the required check is green only when all of that
// happened. No CodeQL is needed here; the CI jobs check the same against the pinned bundle on every run.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { parse } from "yaml";
import {
  configOf,
  extractionGroups,
  moveInto,
  onlyChangedLines,
  partNames,
  PLAN,
  problemsOf,
  PYTHON,
  queryName,
  REST,
} from "./codeql.mjs";
import { REPO_ROOT } from "./seeds.mjs";

const JS_PARTS = partNames().filter((part) => part !== PYTHON);
const listed = Object.values(PLAN.queries).flat();

/** The queries of `suite` that CodeQL's `query-filters` leave in a part. */
function selected(part, suite) {
  const [filter] = configOf(part).config["query-filters"];
  return filter.include
    ? suite.filter((id) => filter.include.id.includes(id))
    : suite.filter((id) => !filter.exclude.id.includes(id));
}

test("the JavaScript parts run every query once, and one a later bundle adds lands in the last part", () => {
  assert.equal(new Set(listed).size, listed.length, "no query is listed twice");
  const suite = [...listed, "js/not-listed", "js/added-by-the-next-bundle"];
  assert.deepEqual(JS_PARTS.flatMap((part) => selected(part, suite)).sort(), suite.toSorted());
  assert.deepEqual(selected(REST, suite), ["js/not-listed", "js/added-by-the-next-bundle"]);
  // A query the next bundle drops takes nothing else with it.
  assert.deepEqual(
    JS_PARTS.flatMap((part) => selected(part, suite.slice(1))).sort(),
    suite.slice(1).toSorted(),
  );
});

test("no part leaves out a file or runs other queries than the default suite", () => {
  for (const part of partNames()) {
    const { languages, config } = configOf(part);
    assert.equal(languages, part === PYTHON ? "python" : "javascript-typescript");
    assert.deepEqual(config["paths-ignore"], ["scripts/ci/security/selftest/fixtures"]);
    assert.deepEqual(
      Object.keys(config),
      part === PYTHON ? ["paths-ignore"] : ["paths-ignore", "query-filters"],
    );
  }
  assert.throws(() => configOf("javascript-99"), /no CodeQL part/);
});

test("each path goes to exactly one extractor process, also in a directory nobody listed", () => {
  const under = (path, dir) => dir === "." || path === dir || path.startsWith(`${dir}/`);
  const reads =
    (path) =>
    ({ include, exclude }) =>
      include.some((dir) => under(path, dir)) && !exclude.some((dir) => under(path, dir));
  for (const gone of [[], ["packages/cli"], PLAN.extraction.flat()]) {
    const groups = extractionGroups(
      PLAN.extraction,
      PLAN.pathsIgnore,
      (path) => !gone.includes(path),
    );
    for (const path of [
      ...PLAN.extraction.flat().map((dir) => `${dir}/src/a.ts`),
      "packages/new/a.ts",
      "a.mjs",
      "new/b.ts",
    ])
      assert.equal(groups.filter(reads(path)).length, 1, `${path} without ${gone}`);
    for (const path of PLAN.pathsIgnore)
      assert.equal(groups.filter(reads(`${path}/x.js`)).length, 0);
  }
});

test("joining the extractors' files keeps every file and refuses two that disagree", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codeql-join-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), gzipSync(text));
  };
  put("0/a.trap.gz", "a\n");
  put("0/extern.trap.gz", "x\nextraction_time(#1,0,0,5.0)\n");
  put("1/deep/b.trap.gz", "b\n");
  put("1/extern.trap.gz", "x\nextraction_time(#1,0,0,7.0)\n");
  for (const part of ["0", "1"]) moveInto(join(root, part), join(root, "all"));
  for (const file of ["a.trap.gz", "deep/b.trap.gz", "extern.trap.gz"])
    assert.ok(existsSync(join(root, "all", file)), file);
  put("2/extern.trap.gz", "y\n");
  assert.throws(
    () => moveInto(join(root, "2"), join(root, "all")),
    /two extractors disagree about extern/,
  );
});

const COMMIT = "a".repeat(40);
const receipts = () => {
  const suite = [...JS_PARTS, "extra"].map((name) => `codeql/javascript-queries/${name}`);
  return partNames().map((part) => {
    const python = part === PYTHON;
    const ran = python ? ["codeql/python-queries/q"] : [`codeql/javascript-queries/${part}`];
    if (part === REST) ran.push("codeql/javascript-queries/extra");
    return {
      part,
      language: python ? "python" : "javascript",
      commit: COMMIT,
      changedLinesOnly: false,
      suite: python ? ran : suite,
      ran,
    };
  });
};

test("the parts are accepted only as one full analysis of this commit", () => {
  assert.deepEqual(problemsOf(receipts(), COMMIT), []);
  const broken = (change) => {
    const all = receipts();
    return problemsOf(change(all) ?? all, COMMIT).join("\n");
  };
  assert.match(
    broken((all) => all.slice(1)),
    /part python has 0 results/,
  );
  assert.match(
    broken((all) => all.filter(({ part }) => part !== "javascript-2")),
    /javascript-2 did not run/,
  );
  assert.match(
    broken((all) => [...all, all[1]]),
    /part javascript-1 has 2 results/,
  );
  assert.match(
    broken((all) => void (all[2].ran = [])),
    /javascript-2 did not run/,
  );
  assert.match(
    broken((all) => void all[2].ran.push(...all[1].ran)),
    /javascript-1 ran in 2 parts/,
  );
  assert.match(
    broken((all) => void all[2].ran.push("codeql/other/q")),
    /codeql\/other\/q is not in the javascript suite/,
  );
  assert.match(
    broken((all) => void (all[3].suite = all[3].suite.slice(1))),
    /do not agree on one query suite/,
  );
  assert.match(
    broken((all) => void (all[3].commit = "b".repeat(40))),
    /part javascript-3 analysed b+, not a+/,
  );
  assert.match(
    broken((all) => void (all[3].changedLinesOnly = true)),
    /others only the changed lines/,
  );
  const changedLines = receipts().map((receipt) => ({ ...receipt, changedLinesOnly: true }));
  assert.deepEqual(problemsOf(changedLines, COMMIT), []);
  assert.match(problemsOf(receipts(), undefined).join("\n"), /not undefined/);
  assert.match(problemsOf([], COMMIT).join("\n"), /javascript parts do not agree/);
});

test("a scan of the changed lines alone is told from a full one by the action's mark", () => {
  const runs = (...modes) => ({
    runs: modes.map((incrementalMode) => ({ properties: { incrementalMode } })),
  });
  assert.equal(onlyChangedLines({ runs: [{}] }), false);
  assert.equal(onlyChangedLines(runs("overlay")), false);
  assert.equal(onlyChangedLines(runs("diff-informed")), true);
  assert.equal(onlyChangedLines(runs("diff-informed,overlay")), true);
});

test("a query and its result in a database have one name", () => {
  const name = "codeql/javascript-queries/Security/CWE-022/TaintedPath";
  assert.equal(
    queryName("/x/codeql/qlpacks/codeql/javascript-queries/2.4.6/Security/CWE-022/TaintedPath.ql"),
    name,
  );
  assert.equal(queryName(`${name}.bqrs`), name);
});

test("the workflow runs every part, and the required check is green only when each one is", () => {
  const { jobs } = parse(readFileSync(join(REPO_ROOT, ".github/workflows/security.yml"), "utf8"));
  const { "codeql-part": part, codeql: gate } = jobs;
  assert.deepEqual(part.strategy, { "fail-fast": false, matrix: { part: partNames() } });
  // The ruleset requires this name; the job id and the category are what GitHub knows the analysis by.
  assert.equal(gate.name, "CodeQL (public repository only)");
  assert.deepEqual(gate.needs, ["codeql-part"]);
  const condition = part.if.slice("${{ ".length, -" }}".length);
  assert.equal(gate.if, `\${{ always() && (${condition}) }}`);
  assert.deepEqual(gate.steps[0].env, { RESULT: "${{ needs.codeql-part.result }}" });
  assert.equal(gate.steps[0].run, 'echo "$RESULT" && test "$RESULT" = success');
  assert.equal(gate.steps[0].if, undefined);

  const isPublic = "steps.visibility.outputs.public == 'true'";
  for (const [id, job] of [
    ["codeql-part", part],
    ["codeql", gate],
  ]) {
    assert.equal(job["continue-on-error"], undefined, id);
    const own = job.steps.filter((step) => step.id !== "visibility" && step !== gate.steps[0]);
    for (const step of own) {
      assert.equal(step["continue-on-error"], undefined, step.name);
      assert.equal(
        step.if,
        step.name === "Build the JavaScript database"
          ? `${isPublic} && matrix.part != 'python'`
          : isPublic,
        step.name,
      );
    }
  }
  const using = (job, action) => job.steps.find((step) => step.uses?.startsWith(action)).with;
  assert.equal(using(part, "github/codeql-action/analyze").upload, "never");
  for (const step of [
    using(part, "github/codeql-action/analyze"),
    using(gate, "github/codeql-action/upload-sarif"),
  ])
    assert.equal(step.category, "omega-oss");
  assert.equal(using(part, "actions/upload-artifact")["if-no-files-found"], "error");
});
