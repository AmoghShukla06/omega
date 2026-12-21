// CONTRIBUTING's setup is enough for the API report checks, and it names the packages
// the API report rule covers by pointing at the files that list them, which agree with each other.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { TOOL_DIRECTORY } from "./api-reports.mjs";
import { REPO_ROOT, REPORTS_DIRECTORY, STABILITY_FILE, readJson, typedEntries } from "./lib/policy.mjs";

const contributing = readFileSync(path.join(REPO_ROOT, "CONTRIBUTING.md"), "utf8");

test("CONTRIBUTING's setup block installs API Extractor", () => {
  const setup = /## Your first change[\s\S]*?```bash\n([\s\S]*?)```/.exec(contributing)?.[1] ?? "";
  assert.match(setup, new RegExp(`^npm ci --ignore-scripts --prefix ${TOOL_DIRECTORY}$`, "m"));
});

test("CONTRIBUTING points the API report rule at the shipped-package lists, and those lists agree", () => {
  assert.match(contributing, /`release\/distribution\.json`/);
  assert.match(contributing, /`release\/export-stability\.json`/);
  const { ship } = readJson(REPO_ROOT, "release/distribution.json");
  const shipped = [ship.cli, ...ship.libraries].sort();
  const stability = readJson(REPO_ROOT, STABILITY_FILE).packages;
  const reported = Object.keys(stability).sort();
  assert.deepEqual(reported, shipped);
  // A package that ships no type declarations (no `types` in its exports) has nothing for API
  // Extractor to report: it gets no folder, and its stability record lists no entries.
  const typed = shipped.filter((name) => typedEntries(REPO_ROOT, name).length > 0);
  for (const name of shipped.filter((entry) => !typed.includes(entry))) {
    assert.deepEqual(Object.keys(stability[name].entries ?? {}), [], `${name} ships no types, so it has no reported entries`);
  }
  const folders = readdirSync(path.join(REPO_ROOT, REPORTS_DIRECTORY))
    .filter((name) => statSync(path.join(REPO_ROOT, REPORTS_DIRECTORY, name)).isDirectory())
    .sort();
  assert.deepEqual(folders, typed.map((name) => name.replace(/^@omega\//, "")).sort());
});
