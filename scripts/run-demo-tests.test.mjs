// pnpm test:demos runs every demo test, keeps going past a failure and reports each result.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { demoScripts, runAll, summarize } from "./run-demo-tests.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

test("demoScripts picks only the test:demo-* scripts, in order", () => {
  assert.deepEqual(demoScripts({ test: "x", "test:demo-rsi-b": "b", "test:demos": "all", "test:demo-rsi-a": "a", "test:demo": "y" }), ["test:demo-rsi-b", "test:demo-rsi-a"]);
  assert.deepEqual(demoScripts(undefined), []);
});

test("runAll runs every script after a failure and exits 1 with each result reported", () => {
  const ran = [];
  let clock = 0;
  const { lines, exitCode } = runAll(["test:demo-a", "test:demo-b", "test:demo-c"], (script) => {
    ran.push(script);
    return script === "test:demo-a" ? 7 : 0;
  }, () => (clock += 500));
  assert.deepEqual(ran, ["test:demo-a", "test:demo-b", "test:demo-c"]);
  assert.equal(exitCode, 1);
  assert.ok(lines.includes("  FAIL  test:demo-a (0.5 s, exit 7)"));
  assert.ok(lines.includes("  pass  test:demo-b (0.5 s)"));
  assert.ok(lines.includes("  pass  test:demo-c (0.5 s)"));
  assert.equal(lines.at(-1), "2 of 3 demo tests passed.");
});

test("summarize passes only when every demo passed, and fails when there are none", () => {
  assert.equal(summarize([{ script: "test:demo-a", status: 0, seconds: 1 }]).exitCode, 0);
  assert.equal(summarize([]).exitCode, 1);
});

test("package.json: test:demos is the runner and every test:demo-* script names a demo that exists", () => {
  assert.equal(PACKAGE.scripts["test:demos"], "node scripts/run-demo-tests.mjs");
  const scripts = demoScripts(PACKAGE.scripts);
  assert.ok(scripts.length >= 6, "the RSI demos a, b, d, e, f and the journey");
  for (const script of scripts) {
    const dir = join(ROOT, "examples/demos", script.slice("test:demo-".length));
    assert.ok(existsSync(dir), `${script}: ${dir} exists`);
    assert.ok(!PACKAGE.scripts[script].includes("--if-present"), `${script} does not hide a missing script`);
  }
});

test("test:demo-rsi-e runs its demo test file through its own vitest config", () => {
  assert.match(PACKAGE.scripts["test:demo-rsi-e"], /--root \.\.\/\.\. --config examples\/demos\/rsi-e\/vitest\.config\.ts/);
});

test("the blocking verify-examples job of ci.yml runs the demo tests", () => {
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const lines = ci.split("\n");
  const start = lines.indexOf("  verify-examples:");
  const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line));
  assert.ok(lines.slice(start, end).some((line) => /^ {8}run: pnpm test:demos$/.test(line)));
});
