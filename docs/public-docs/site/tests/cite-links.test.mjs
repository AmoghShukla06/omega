/**
 * Code citations (`path:n` and `path:n-m` in a code span) link to their lines: in an
 * internal or preview build they point at the repository at the built commit; a release build of a
 * repository that is not public keeps them as text. A citation whose file or range does
 * not exist stays text and is counted as a warning, and never fails the build.
 *
 *   node --test docs/public-docs/site/tests/cite-links.test.mjs
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { renderInline } from "../blocks/_inline.mjs";
import { citeLinksEnabled } from "../build.mjs";
import { build, makeFixture, REPO } from "./_fixture.mjs";

const stub = (relative, start, end) => `https://example.test/${relative}#L${start}${end !== start ? `-L${end}` : ""}`;

test("a citation code span becomes a link to its lines", () => {
  assert.equal(
    renderInline("See `packages/core/src/a.ts:10-20` here.", { citeResolver: stub }),
    'See <a class="cite" href="https://example.test/packages/core/src/a.ts#L10-L20"><code>packages/core/src/a.ts:10-20</code></a> here.'
  );
  assert.equal(
    renderInline("`scripts/docs/x.mjs:7`", { citeResolver: stub }),
    '<a class="cite" href="https://example.test/scripts/docs/x.mjs#L7"><code>scripts/docs/x.mjs:7</code></a>'
  );
});

test("other code spans, and citations inside a link, stay plain", () => {
  assert.equal(renderInline("Run `npm test` and `a.ts:3`.", { citeResolver: stub }), "Run <code>npm test</code> and <code>a.ts:3</code>.");
  const linked = renderInline("[`packages/core/src/a.ts:1-2`](guide.md)", { citeResolver: stub });
  assert.equal(linked, '<a href="guide.md"><code>packages/core/src/a.ts:1-2</code></a>');
});

test("without a resolver, or when it refuses, a citation stays plain", () => {
  assert.equal(renderInline("`packages/core/src/a.ts:10-20`"), "<code>packages/core/src/a.ts:10-20</code>");
  assert.equal(renderInline("`packages/core/src/a.ts:10-20`", { citeResolver: () => null }), "<code>packages/core/src/a.ts:10-20</code>");
});

async function pageHtml(fixture, slug) {
  return readFile(path.join(fixture.out, `${slug}.html`), "utf8");
}

const CITING_PAGE = {
  "docs/public-docs/installation.md":
    "# Installation\n\nThe constant is at `packages/x/src/file.ts:2-3`, and one past the end at `packages/x/src/file.ts:9`.\n"
};

test("a preview build links an in-range citation and leaves an out-of-range one as text", async (t) => {
  const fixture = await makeFixture(t, CITING_PAGE);
  const result = await build(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  assert.equal(result.citeLinks, true);
  assert.equal(result.citations, 1);
  assert.equal(result.citeWarnings.length, 1);
  assert.match(result.citeWarnings[0].reason, /past the end/);
  const html = await pageHtml(fixture, "installation");
  assert.ok(html.includes(`<a class="cite" href="${REPO}/blob/`), html);
  assert.ok(html.includes("/packages/x/src/file.ts#L2-L3\"><code>packages/x/src/file.ts:2-3</code></a>"), html);
  assert.ok(html.includes("<code>packages/x/src/file.ts:9</code>"), "the out-of-range citation stays text");
  assert.ok(!html.includes("file.ts#L9"), "no link to a line past the end");
});

test("the build mode decides: release of a private repository keeps text; preview and --repo-public link", () => {
  assert.equal(citeLinksEnabled({}), true, "an internal or preview build links citations");
  assert.equal(citeLinksEnabled({ release: true }), false, "a release build of a private repository keeps them as text");
  assert.equal(citeLinksEnabled({ release: true, repoPublic: true }), true, "a public repository links them, release or not");
  assert.equal(citeLinksEnabled({ release: false, citeLinks: false }), false, "citeLinks overrides");
});

test("with citation links off, a built page keeps citations as text", async (t) => {
  const fixture = await makeFixture(t, CITING_PAGE);
  const result = await build(fixture, { citeLinks: false });
  assert.equal(result.citeLinks, false);
  const html = await pageHtml(fixture, "installation");
  assert.ok(html.includes("<code>packages/x/src/file.ts:2-3</code>"), html);
  assert.ok(!html.includes('class="cite"'));
});

test("--repo-public links citations", async (t) => {
  const fixture = await makeFixture(t, CITING_PAGE);
  const result = await build(fixture, { repoPublic: true });
  assert.equal(result.citeLinks, true);
  assert.ok((await pageHtml(fixture, "installation")).includes('class="cite"'));
});
