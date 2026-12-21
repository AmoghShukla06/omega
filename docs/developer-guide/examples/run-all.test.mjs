/**
 * Tests for the developer-guide gate (`run-all.mjs`): that it passes the examples as they are, and
 * that it FAILS when an example is broken in a way an exit code cannot see.
 *
 *     node --test docs/developer-guide/examples/run-all.test.mjs
 *
 * The end-to-end tests copy a real example into a temporary folder, rewrite its `@omega/core` import
 * to the built package's absolute path (the temporary folder has no node_modules), optionally break
 * it, and run the gate over that folder with `--examples-dir`.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXPECT, checkOutput, listExamples, readDocFences, selfCheck } from "./run-all.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");
const CORE = pathToFileURL(join(REPO, "packages/core/dist/index.js")).href;
const RUN_ALL = join(HERE, "run-all.mjs");

test("every example has output markers, and every marker set names an example", () => {
  assert.deepEqual(listExamples().sort(), Object.keys(EXPECT).sort());
});

test("the self-check rejects every known-bad run", () => {
  assert.deepEqual(selfCheck(), []);
});

test("the F-121 output fails even with exit 0", () => {
  const out = "events: undefined:activated undefined:completed\n";
  const problems = checkOutput("04-organs-three-modes.mjs", { code: 0, out, err: "" }, EXPECT["04-organs-three-modes.mjs"]);
  assert.ok(problems.some((problem) => problem.startsWith("missing output marker")), problems.join("\n"));
  assert.ok(problems.some((problem) => problem.startsWith("printed undefined")), problems.join("\n"));
});

test("a stray `undefined` fails even when every marker is present", () => {
  const markers = EXPECT["02-memory-store-and-recall.mjs"];
  const out = [...markers, "score: undefined"].join("\n");
  const problems = checkOutput("02-memory-store-and-recall.mjs", { code: 0, out, err: "" }, markers);
  assert.deepEqual(problems, ["printed undefined: score: undefined"]);
});

test("an expected line may say `undefined` (a real error message)", () => {
  const markers = EXPECT["01-quickstart.mjs"];
  assert.deepEqual(checkOutput("01-quickstart.mjs", { code: 0, out: markers.join("\n"), err: "" }, markers), []);
});

test("markers must appear in order", () => {
  const markers = EXPECT["02-memory-inside-an-agent.mjs"];
  const out = [...markers].reverse().join("\n");
  const problems = checkOutput("02-memory-inside-an-agent.mjs", { code: 0, out, err: "" }, markers);
  assert.ok(problems.some((problem) => problem.startsWith("missing output marker")), problems.join("\n"));
});

test("a chapter output block that the example does not print fails", () => {
  const markers = EXPECT["02-memory-store-and-recall.mjs"];
  const fence = { page: "02-memory.md", line: 1, file: "02-memory-store-and-recall.mjs", lines: ["RESULT_COUNT 3"] };
  const problems = checkOutput("02-memory-store-and-recall.mjs", { code: 0, out: markers.join("\n"), err: "" }, markers, [fence]);
  assert.deepEqual(problems, ["02-memory.md:1 shows a line this example does not print (in that order): RESULT_COUNT 3"]);
});

test("durationMs is masked on both sides", () => {
  const markers = EXPECT["03-tools.mjs"];
  const printed = 'failing tool -> [{"id":"c2","name":"boom","ok":false,"content":null,"error":"upstream is down","metadata":{"durationMs":7},"effect":"effect_started"}]';
  const shown = printed.replace('"durationMs":7', '"durationMs":0');
  const fence = { page: "03-tools.md", line: 1, file: "03-tools.mjs", lines: [shown] };
  const out = markers.map((marker) => (marker instanceof RegExp ? printed : marker)).join("\n");
  assert.deepEqual(checkOutput("03-tools.mjs", { code: 0, out, err: "" }, markers, [fence]), []);
});

test("every chapter output block names an example this gate runs", () => {
  const fences = readDocFences();
  assert.ok(fences.length > 0, "the chapters should mark their output blocks");
  for (const fence of fences) assert.ok(listExamples().includes(fence.file), `${fence.page}:${fence.line} -> ${fence.path}`);
});

/** Copy an example into a temporary folder, runnable from there, with `mutate` applied to its source. */
function runGateOnCopy(file, mutate = (source) => source, env = process.env) {
  const dir = mkdtempSync(join(tmpdir(), "omega-guide-gate-"));
  try {
    const source = readFileSync(join(HERE, file), "utf8").replaceAll('from "@omega/core"', `from ${JSON.stringify(CORE)}`);
    const mutated = mutate(source);
    assert.notEqual(mutated, undefined);
    writeFileSync(join(dir, file), mutated);
    return spawnSync(process.execPath, [RUN_ALL, "--examples-dir", dir], { cwd: REPO, encoding: "utf8", timeout: 120_000, env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A browser opener and an installed codex (under node_modules, so the sign-in guard counts it as the
 * real CLI), both first on PATH. Each logs its call and exits 0: if the guard ever let one through,
 * the log would show it, instead of a real browser or codex starting.
 */
function signInStandIns() {
  const root = mkdtempSync(join(tmpdir(), "omega-guide-gate-sign-in-"));
  const log = join(root, "calls.log");
  const openers = join(root, "bin");
  const installed = join(root, "node_modules", ".bin");
  for (const [dir, name] of [[openers, "open"], [openers, "xdg-open"], [installed, "codex"]]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(log)}\nexit 0\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return { root, log, PATH: [openers, installed, process.env.PATH].join(":") };
}

test("end to end: the unmodified example passes from a copy", () => {
  const result = runGateOnCopy("04-organs-three-modes.mjs");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /PASS {2}04-organs-three-modes\.mjs/);
});

test("end to end: re-introducing F-121 (e.hookId) turns the gate red although the example exits 0", () => {
  const result = runGateOnCopy("04-organs-three-modes.mjs", (source) => {
    const broken = source.replace("`${e.organId}:${e.kind}`", "`${e.hookId}:${e.kind}`");
    assert.notEqual(broken, source, "the mutation must apply");
    return broken;
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /FAIL {2}04-organs-three-modes\.mjs/);
  assert.match(result.stdout, /printed undefined: events: undefined:activated/);
  assert.doesNotMatch(result.stdout, /exit 1:/, "the example itself still exits 0: only the output check catches it");
});

test("end to end: a dropped step (a missing output line) turns the gate red", () => {
  const result = runGateOnCopy("04-organs-three-modes.mjs", (source) => {
    const broken = source.replace('console.log("no-evidence allowed:", denied.allowed);\n', "");
    assert.notEqual(broken, source, "the mutation must apply");
    return broken;
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /missing output marker 3\/7: no-evidence allowed: false/);
});

test("end to end: an example with no markers fails instead of passing by being new", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-guide-gate-"));
  try {
    writeFileSync(join(dir, "07-new-chapter.mjs"), 'console.log("hello");\n');
    const unmarked = spawnSync(process.execPath, [RUN_ALL, "--examples-dir", dir], { cwd: REPO, encoding: "utf8" });
    assert.equal(unmarked.status, 1, unmarked.stdout);
    assert.match(unmarked.stdout, /no output markers: add an EXPECT entry for 07-new-chapter\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end to end: an example that opens a browser or starts codex, and swallows the refusal, turns the gate red", () => {
  const standIns = signInStandIns();
  try {
    const result = runGateOnCopy(
      "01-quickstart.mjs",
      (source) =>
        `${source}\nimport { spawnSync as reachSignIn } from "node:child_process";\n` +
        'for (const [command, args] of [["open", ["https://example.com/via-guide-example"]], ["codex", ["login"]]]) {\n' +
        '  try { reachSignIn(command, args, { stdio: "ignore" }); } catch {}\n' +
        "}\n",
      { ...process.env, PATH: standIns.PATH }
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /FAIL {2}01-quickstart\.mjs/);
    assert.match(result.stdout, /reached a sign-in: opens a browser \(open https:\/\/example\.com\/via-guide-example\)/);
    assert.match(result.stdout, /reached a sign-in: starts the real codex CLI/);
    assert.equal(existsSync(standIns.log) ? readFileSync(standIns.log, "utf8") : "", "", "neither stand-in ran");
  } finally {
    rmSync(standIns.root, { recursive: true, force: true });
  }
});

test("the self-check rejects a run that reached a sign-in, even with exit 0 and every marker printed", () => {
  const markers = EXPECT["01-quickstart.mjs"];
  const err = "Tests must not reach a real sign-in, but this test tried to:\n  - opens a browser (open https://example.com/)\nInject the seam instead.";
  assert.deepEqual(checkOutput("01-quickstart.mjs", { code: 0, out: markers.join("\n"), err }, markers), [
    "reached a sign-in: opens a browser (open https://example.com/)"
  ]);
});
