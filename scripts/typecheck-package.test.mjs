import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "typecheck-package.mjs");

/** Runs the script in a package whose compiler is `source`. */
function run(t, source, nodeOptions) {
  const dir = mkdtempSync(path.join(tmpdir(), "typecheck-package-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "node_modules/typescript/bin"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), "{}");
  writeFileSync(path.join(dir, "node_modules/typescript/package.json"), "{}");
  writeFileSync(path.join(dir, "node_modules/typescript/bin/tsc"), source);
  const { NODE_OPTIONS: _, ...env } = process.env;
  return spawnSync(process.execPath, [SCRIPT, "-p", "tsconfig.json"], {
    cwd: dir,
    encoding: "utf8",
    env: nodeOptions === undefined ? env : { ...env, NODE_OPTIONS: nodeOptions },
  });
}

const REPORT = `console.log(JSON.stringify({ args: process.argv.slice(2), mb: require("node:v8").getHeapStatistics().heap_size_limit / 2 ** 20 }));`;

test("the compiler gets a heap of at least 6 GB, and a larger one of the caller stays", (t) => {
  for (const [nodeOptions, least, most] of [
    [undefined, 6144, Number.POSITIVE_INFINITY],
    ["--max-old-space-size=2048", 6144, 7000],
    ["--max-old-space-size=9000", 9000, 10000],
  ]) {
    const { stdout, stderr } = run(t, REPORT, nodeOptions);
    assert.equal(stderr, "");
    const { args, mb } = JSON.parse(stdout);
    assert.deepEqual(args, ["-p", "tsconfig.json"]);
    assert.ok(mb >= least && mb < most, `${nodeOptions}: ${mb} MB`);
  }
});

test("a failed or killed compiler fails the script", (t) => {
  assert.equal(run(t, "process.exit(2);").status, 2);
  const killed = run(t, `process.kill(process.pid, "SIGKILL");`);
  assert.notEqual(killed.status, 0);
});
