// The source manifests build the newest recorded release (or a later one): on the real repository,
// and on fixtures that break one rule each.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { sourceVersionProblems } from "./check-source-version.mjs";
import { REPO_ROOT } from "./lib/policy.mjs";

function fixture(
  t,
  {
    root = "1.4.1",
    packages = { core: "1.4.1", sdk: "1.4.1" },
    releases = ["1.0.0", "1.4.1"],
  } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-source-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file, value) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), JSON.stringify(value));
  };
  write("package.json", { name: "omega", version: root });
  for (const [name, version] of Object.entries(packages))
    write(`packages/${name}/package.json`, { name: `@omega/${name}`, version });
  write("release/version-policy.json", {
    releases: releases.map((version, index) => ({
      version,
      date: `2026-12-1${index}`,
      commit: String(index).repeat(40),
    })),
  });
  return dir;
}

test("the repository's manifests build the newest recorded release or later", () => {
  assert.deepEqual(sourceVersionProblems(REPO_ROOT), []);
});

test("manifests at the newest recorded release, or ahead of it, pass", (t) => {
  assert.deepEqual(sourceVersionProblems(fixture(t)), []);
  assert.deepEqual(
    sourceVersionProblems(fixture(t, { root: "1.5.0", packages: { core: "1.5.0" } })),
    [],
  );
  assert.deepEqual(sourceVersionProblems(fixture(t, { releases: [] })), []);
});

test("manifests left behind the newest recorded release fail", (t) => {
  const problems = sourceVersionProblems(
    fixture(t, { root: "1.0.1", packages: { core: "1.0.1" }, releases: ["1.0.1", "1.4.1"] }),
  );
  assert.equal(problems.length, 1);
  assert.match(
    problems[0],
    /package\.json is at 1\.0\.1, behind the newest recorded release 1\.4\.1/,
  );
});

test("a package at another version than the root fails", (t) => {
  const problems = sourceVersionProblems(fixture(t, { packages: { core: "1.4.1", sdk: "1.0.1" } }));
  assert.deepEqual(problems, [
    "packages/sdk/package.json is at 1.0.1, expected 1.4.1 (package.json): every package builds the same version",
  ]);
});

test("a root version that is not x.y.z fails", (t) => {
  assert.match(
    sourceVersionProblems(fixture(t, { root: "latest" }))[0],
    /is not an x\.y\.z version/,
  );
});
