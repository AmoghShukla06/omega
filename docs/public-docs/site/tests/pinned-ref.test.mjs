/**
 * Mode B links pin to the commit the site was built from (r7, item 2).
 *
 * A link to `blob/dev/<file>#L10-L23` drifts when dev moves on: the line range then points at
 * other code. Built with --repo-public from a git checkout and no --repo-ref, every link to a
 * file or directory in the repository (`blob/`, `tree/`, `raw/`) carries the built commit's sha.
 * The edit link targets the branch, because a host's editor commits to a branch, not to a sha.
 * An explicit --repo-ref keeps the ref it names.
 *
 *   node --test docs/public-docs/site/tests/pinned-ref.test.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { build, FENCE, makeFixture, REPO } from "./_fixture.mjs";

const PAGE = [
  "# Agents",
  "<!-- page: type=core-component status=ready evidence=ci -->",
  "",
  "<!-- include: examples/cookbook/01-hello/index.mjs#L2-L3 -->",
  `${FENCE}js`,
  "const two = 2;",
  "console.log(one + two);",
  FENCE,
  "",
  "Read [the source](../../../packages/x/src/file.ts).",
  ""
].join("\n");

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

async function htmlFiles(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(".html")) found.push(path.join(entry.parentPath ?? entry.path, entry.name));
  }
  return found;
}

/** Every href into the repository's files (`blob/`, `tree/`, `raw/`) in the built site, by page. */
async function repositoryFileHrefs(out) {
  const hrefs = [];
  for (const file of await htmlFiles(out)) {
    const html = await readFile(file, "utf8");
    for (const match of html.matchAll(/href="([^"]+)"/g)) {
      const href = match[1].replace(/&amp;/g, "&");
      if (href.startsWith(`${REPO}/blob/`) || href.startsWith(`${REPO}/tree/`) || href.startsWith(`${REPO}/raw/`)) hrefs.push([path.relative(out, file), href]);
    }
  }
  return hrefs;
}

test("mode B from a git checkout: every repository file link carries the built commit's sha", async (t) => {
  const fixture = await makeFixture(t, { "docs/public-docs/guides/agents.md": PAGE });
  const sha = commitAll(fixture.root);
  const result = await build(fixture, { repoPublic: true });
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  const hrefs = await repositoryFileHrefs(fixture.out);
  const agents = hrefs.filter(([page]) => page === path.join("guides", "agents.html")).map(([, href]) => href);
  assert.ok(agents.includes(`${REPO}/blob/${sha}/examples/cookbook/01-hello/index.mjs#L2-L3`), agents.join("\n"));
  assert.ok(agents.includes(`${REPO}/blob/${sha}/examples/cookbook/01-hello/index.test.mjs`), "View test source pins the sha too");
  assert.ok(hrefs.length > agents.length, "other pages link the repository as well");
  for (const [page, href] of hrefs) assert.ok(href.includes(`/${sha}/`), `${page}: ${href} does not carry ${sha}`);

  const agentsHtml = await readFile(path.join(fixture.out, "guides", "agents.html"), "utf8");
  assert.match(agentsHtml, new RegExp(`href="${REPO}/edit/main/docs/public-docs/guides/agents\\.md"`), "the edit link targets the branch");
});

test("mode B with an explicit --repo-ref keeps that ref", async (t) => {
  const fixture = await makeFixture(t, { "docs/public-docs/guides/agents.md": PAGE });
  commitAll(fixture.root);
  const result = await build(fixture, { repoPublic: true, repoRef: "v9" });
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  for (const [page, href] of await repositoryFileHrefs(fixture.out)) assert.ok(href.includes("/v9/"), `${page}: ${href}`);
  const dev = await makeFixture(t, { "docs/public-docs/guides/agents.md": PAGE });
  commitAll(dev.root);
  assert.equal((await build(dev, { repoPublic: true, repoRef: "dev" })).ok, true);
  for (const [page, href] of await repositoryFileHrefs(dev.out)) assert.ok(href.includes("/dev/"), `an explicit --repo-ref dev is kept: ${page}: ${href}`);
});

// `pnpm docs:site` (mode A, no --repo-ref) linked 12,042 files at `blob/dev/`, a branch
// the public repository does not have. The default never names `dev`.
test("mode A from a git checkout with no --repo-ref: repository file links carry the built commit's sha, none dev", async (t) => {
  const fixture = await makeFixture(t, { "docs/public-docs/guides/agents.md": PAGE });
  const sha = commitAll(fixture.root);
  const result = await build(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  const hrefs = await repositoryFileHrefs(fixture.out);
  assert.ok(hrefs.length > 0, "mode A still writes code title bar and Verified by links");
  for (const [page, href] of hrefs) {
    assert.ok(href.includes(`/${sha}/`), `${page}: ${href} does not carry ${sha}`);
    assert.ok(!href.includes("/dev/"), `${page}: ${href} names the dev branch`);
  }
});

test("no git checkout and no --repo-ref: repository file links use main, never dev", async (t) => {
  const fixture = await makeFixture(t, { "docs/public-docs/guides/agents.md": PAGE });
  const result = await build(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  const hrefs = await repositoryFileHrefs(fixture.out);
  assert.ok(hrefs.length > 0);
  for (const [page, href] of hrefs) assert.ok(/\/(?:blob|tree|raw)\/main\//.test(href), `${page}: ${href}`);
});
