/**
 * A test result from another commit is marked stale. When a page's repository
 * links pin a commit (mode B from a git checkout, or a --repo-ref that is a sha) and the build's
 * docs-evidence.json was recorded at a different commit, each Tested chip says so and the page's
 * "Tested in CI" badge does not stay green, with or without --release.
 *
 *   node --test docs/public-docs/site/tests/evidence-stale.test.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { build, FENCE, makeFixture } from "./_fixture.mjs";

const OLD = "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
const TEST = "examples/cookbook/01-hello/index.test.mjs";
const PAGE = [
  "# 01 · Hello",
  "<!-- page: type=core-component status=ready evidence=ci -->",
  "",
  "<!-- include: examples/cookbook/01-hello/index.mjs#L1-L2 -->",
  `${FENCE}js`,
  "const one = 1;",
  "const two = 2;",
  FENCE,
  "",
  "<!-- verified-by: examples/cookbook/01-hello/index.test.mjs -->",
  `${FENCE}bash`,
  "node index.mjs",
  FENCE,
  ""
].join("\n");

const evidence = (sha, pass = true) => ({
  schema: "omega-docs-evidence/1",
  sha,
  dirty: false,
  ci: true,
  createdAt: "2026-09-24T00:00:00.000Z",
  runUrl: null,
  runners: { "docs:cookbooks": { entries: 1, passed: pass ? 1 : 0, failed: pass ? 0 : 1 } },
  results: [{ file: TEST, runner: "docs:cookbooks", pass, durationMs: 5, ...(pass ? {} : { reason: "recipe broke" }) }]
});

async function fixtureWith(t, sha, pass = true) {
  const fixture = await makeFixture(t, { "docs/public-docs/cookbook/01-hello.md": PAGE });
  const head = commitAll(fixture.root);
  const file = path.join(fixture.root, "docs-evidence.json");
  await writeFile(file, JSON.stringify(evidence(sha === "HEAD" ? head : sha, pass)));
  return { fixture, head, file };
}

function commitAll(root) {
  const git = (...args) =>
    execFileSync("git", ["-C", root, "-c", "user.name=Docs Test", "-c", "user.email=docs@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
    }).trim();
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  return git("rev-parse", "HEAD");
}

const html = (fixture) => readFile(path.join(fixture.out, "cookbook/01-hello.html"), "utf8");
const chips = (page) => [...page.matchAll(/<a class="code-chip code-tested"[^>]*>[^<]*<\/a>/g)].map((match) => match[0]);
const pageBadge = (page) => /<div class="page-badges"[^>]*>((?:(?!<\/div>)[\s\S])*)<\/div>/.exec(page)?.[1] ?? "";

test("mode B from a git checkout: a result recorded at another commit marks each Tested chip stale, not a green pass", async (t) => {
  const { fixture, head, file } = await fixtureWith(t, OLD);
  const result = await build(fixture, { repoPublic: true, evidence: file });
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  const page = await html(fixture);
  const found = chips(page);
  assert.equal(found.length, 2);
  for (const chip of found) {
    assert.match(chip, /data-evidence="stale"/);
    assert.match(chip, />Passed in CI at 1a2b3c4, not this page&#39;s commit<\/a>$/);
    assert.ok(chip.includes(`this page&#39;s links pin ${head}`), chip);
    assert.doesNotMatch(chip, /data-evidence="passed"/);
  }
  const badge = pageBadge(page);
  assert.match(badge, /data-evidence="ci" data-result="stale"/, badge);
  assert.match(badge, />Runs in CI · result from another commit<\/span>/, badge);
  assert.doesNotMatch(badge, />Tested in CI</, "the green badge is not shown above stale chips");
});

test("a --repo-ref that is a sha pins the page: a result from another sha is stale; a branch ref keeps the result's own words", async (t) => {
  const pinned = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
  const { fixture, file } = await fixtureWith(t, OLD);
  assert.equal((await build(fixture, { repoRef: pinned, evidence: file })).ok, true);
  for (const chip of chips(await html(fixture))) assert.match(chip, /data-evidence="stale"[^>]*>Passed in CI at 1a2b3c4, not this page&#39;s commit<\/a>$/);

  const branch = await fixtureWith(t, OLD);
  assert.equal((await build(branch.fixture, { repoRef: "dev", evidence: branch.file })).ok, true);
  for (const chip of chips(await html(branch.fixture))) assert.match(chip, /data-evidence="passed"[^>]*>Passed in CI · docs:cookbooks · 1a2b3c4<\/a>$/);
});

test("a result recorded at the pinned commit keeps the green chip and badge", async (t) => {
  const { fixture, head, file } = await fixtureWith(t, "HEAD");
  assert.equal((await build(fixture, { repoPublic: true, evidence: file })).ok, true);
  const page = await html(fixture);
  for (const chip of chips(page)) assert.match(chip, new RegExp(`data-evidence="passed"[^>]*>Passed in CI · docs:cookbooks · ${head.slice(0, 7)}</a>$`));
  assert.match(pageBadge(page), /data-evidence="ci">Tested in CI<\/span>/);
});

test("a failing result recorded at another commit is stale too, and its chip keeps the outcome and the reason", async (t) => {
  const { fixture } = await fixtureWith(t, OLD, false);
  assert.equal((await build(fixture, { repoPublic: true, evidence: path.join(fixture.root, "docs-evidence.json") })).ok, true);
  const page = await html(fixture);
  for (const chip of chips(page)) {
    assert.match(chip, /data-evidence="stale"[^>]*>Failed in CI at 1a2b3c4, not this page&#39;s commit<\/a>$/);
    assert.match(chip, /title="[^"]*failed in CI \(docs:cookbooks\)[^"]*: recipe broke;/);
  }
  assert.match(pageBadge(page), /data-result="stale"[^>]*>Runs in CI · result from another commit<\/span>/);
});

test("a --repo-ref that abbreviates the evidence sha (any case) names the same commit, so the chip keeps its pass", async (t) => {
  for (const ref of ["1a2b3c4", "1A2B3C4D5E"]) {
    const { fixture, file } = await fixtureWith(t, OLD);
    assert.equal((await build(fixture, { repoRef: ref, evidence: file })).ok, true);
    for (const chip of chips(await html(fixture))) assert.match(chip, /data-evidence="passed"[^>]*>Passed in CI · docs:cookbooks · 1a2b3c4<\/a>$/, ref);
  }
});

test("--release refuses a chip whose result is from a commit other than the pinned one, even when the evidence is for the built commit", async (t) => {
  const pinned = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
  const { fixture, file } = await fixtureWith(t, "HEAD");
  await assert.rejects(build(fixture, { repoRef: pinned, evidence: file, release: true }), new RegExp(`${TEST}: has a result from [0-9a-f]{40}, and the page's links pin ${pinned}`));
});
