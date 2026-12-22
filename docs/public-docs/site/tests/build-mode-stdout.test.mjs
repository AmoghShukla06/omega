/**
 * The build's last lines name its mode, and count the repository references it checked apart
 * from the repository links it wrote (r5, spec row 4):
 *
 *   mode A (default): N source references checked, M links written
 *   mode B (--repo-public): N checked, M links written
 *
 * Mode A is the default (and a --release build); mode B is a build with --repo-public. M is
 * the number of links to the repository in the HTML pages and Markdown twins the build wrote.
 *
 *   node --test docs/public-docs/site/tests/build-mode-stdout.test.mjs
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { runCli } from "../cli.mjs";
import { build, makeFixture, REPO } from "./_fixture.mjs";

/** Run the CLI on the fixture and return its stdout lines. */
async function cli(fixture, argv) {
  const lines = [];
  const [write, warn] = [process.stdout.write, process.stderr.write];
  process.stdout.write = (chunk) => (lines.push(String(chunk)), true);
  process.stderr.write = () => true; // the fixture's sidebar notes
  let code;
  try {
    code = await runCli(["--out", fixture.out, ...argv], { buildSite: (options) => build(fixture, options), repoRoot: fixture.root, repoUrl: REPO, repoRef: "dev" });
  } finally {
    [process.stdout.write, process.stderr.write] = [write, warn];
  }
  assert.equal(code, 0, lines.join(""));
  return lines.join("").split("\n").filter(Boolean);
}

/** Links to the repository in the written HTML and Markdown files, counted from the files. */
async function repositoryLinks(out) {
  let count = 0;
  const html = new RegExp(`href="${REPO.replace(/[.]/g, "\\.")}(?=[/"#?])`, "g");
  const markdown = new RegExp(`\\]\\(${REPO.replace(/[.]/g, "\\.")}(?=[/)#?\\s])|<${REPO.replace(/[.]/g, "\\.")}(?=[/>#?])`, "g");
  for (const entry of await readdir(out, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    if (entry.name.endsWith(".html")) count += ((await readFile(file, "utf8")).match(html) ?? []).length;
    else if (entry.name.endsWith(".md")) count += ((await readFile(file, "utf8")).match(markdown) ?? []).length;
  }
  return count;
}

test("mode A: the default build names its mode and counts the links it wrote", async (t) => {
  const fixture = await makeFixture(t);
  const lines = await cli(fixture, []);
  const mode = lines.at(-2);
  const match = /^mode A \(default\): (\d+) source references checked, (\d+) links written$/.exec(mode);
  assert.ok(match, `the line before output: ${JSON.stringify(lines)}`);
  assert.ok(Number(match[1]) > 0, "the fixture's repository references are checked");
  assert.match(lines.at(-1), /^output: /);
  assert.equal(Number(match[2]), await repositoryLinks(fixture.out), "the count is the links in the written pages");
  assert.ok(!lines.some((line) => /links into the repository/.test(line)), "no line claims links into the repository");
  assert.ok(lines.some((line) => /^checked \d+ links between pages, \d+ anchors and \d+ snippet sources$/.test(line)), JSON.stringify(lines));
});

test("mode B: --repo-public names its mode and counts the links it wrote", async (t) => {
  const fixture = await makeFixture(t);
  const lines = await cli(fixture, ["--repo-public"]);
  const match = /^mode B \(--repo-public\): (\d+) checked, (\d+) links written$/.exec(lines.at(-2));
  assert.ok(match, JSON.stringify(lines));
  assert.ok(Number(match[1]) > 0);
  const written = await repositoryLinks(fixture.out);
  assert.ok(written > 0, "mode B writes repository links");
  assert.equal(Number(match[2]), written, "the count is the links in the written pages");
});
