import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT } from "./coordinates.mjs";
import { STARTER_SMOKE_CONTRACT } from "./langgraph-python-starter-smoke.mjs";

test("langgraph-python starter smoke contract matches init template and release workflows wire it", () => {
  assert.equal(STARTER_SMOKE_CONTRACT.template, "langgraph-python");
  assert.deepEqual(STARTER_SMOKE_CONTRACT.input, { changeme: "hello" });
  assert.deepEqual(STARTER_SMOKE_CONTRACT.expectedOutput, {
    changeme: "output from call_model for: hello",
  });

  const releaseYml = readFileSync(path.join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
  assert.ok(
    releaseYml.includes("node scripts/release/langgraph-python-starter-smoke.mjs"),
    "release.yml install-proof must run langgraph-python-starter-smoke.mjs",
  );
  const publishYml = readFileSync(path.join(REPO_ROOT, ".github/workflows/publish.yml"), "utf8");
  assert.ok(
    publishYml.includes("node scripts/release/langgraph-python-starter-smoke.mjs"),
    "publish.yml build job must run langgraph-python-starter-smoke.mjs before publishing",
  );
});

test("release.yml and publish.yml run starter smoke against the packed npm tarball (--tarball)", () => {
  for (const rel of [".github/workflows/release.yml", ".github/workflows/publish.yml"]) {
    const text = readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.ok(
      text.includes("langgraph-python-starter-smoke.mjs --tarball"),
      `${rel} must invoke langgraph-python-starter-smoke.mjs with --tarball`,
    );
  }
});
