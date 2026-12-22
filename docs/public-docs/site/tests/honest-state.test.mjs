/**
 * One honest state per code block (r7, item 1).
 *
 * Built without --evidence, no block on a page shows a check mark: the Tested chip reads
 * "Not run in this build", the output chip says CI compares the output and this build carries
 * no result, and the page badge says the same instead of "Tested in CI". The check mark belongs
 * to a passing result attached with --evidence.
 *
 *   node --test docs/public-docs/site/tests/honest-state.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createStamp } from "../lib/evidence.mjs";
import { renderMarkdown } from "../markdown.mjs";
import { REAL_ROOT, REPO } from "./_fixture.mjs";

const SITE = path.join(REAL_ROOT, "docs", "public-docs", "site");
const CSS = readFileSync(path.join(SITE, "assets", "css", "62-code-frame.css"), "utf8");
const RECIPES = ["01-first-agent", "02-tool-calling-agent"];

function render(recipe, evidence = null) {
  const markdown = readFileSync(path.join(REAL_ROOT, "examples", "cookbook", recipe, "README.md"), "utf8");
  const sourceResolver = (kind, target) => `${REPO}/blob/dev/${target}`;
  return renderMarkdown(markdown, { repoRoot: REAL_ROOT, stamp: createStamp(evidence), sourceResolver, linkResolver: (href) => href }).html;
}

/** Selectors of the rules that draw a check mark (U+2713) before a chip. */
const checkMarkSelectors = () =>
  [...CSS.matchAll(/([^{}]+)\{[^}]*content:\s*"\\2713"[^}]*\}/g)].flatMap((match) => match[1].split(",").map((selector) => selector.trim()));

test("the check mark is drawn only for a chip with a passing result", () => {
  const selectors = checkMarkSelectors();
  assert.ok(selectors.length > 0, "a passing chip keeps its check mark");
  for (const selector of selectors) assert.match(selector, /\[data-evidence="passed"\]/, `${selector} draws a check mark without a passing result`);
});

for (const recipe of RECIPES) {
  test(`cookbook ${recipe} built without --evidence: no check mark, and no badge or chip contradicts "no result"`, () => {
    const html = render(recipe);
    const chips = [...html.matchAll(/<(span|a) class="code-chip [^"]*"[^>]*>[^<]*<\/\1>/g)].map((match) => match[0]);
    assert.ok(chips.length >= 2, "the recipe has a Tested chip and an output chip");
    for (const chip of chips) {
      assert.match(chip, /data-evidence="not-run"/, `${chip} carries the build's state`);
      assert.doesNotMatch(chip, /✓/);
    }
    const output = /<span class="code-chip code-checked"[^>]*>Checked in CI<\/span>(<span class="code-check-state"[^>]*>[^<]*<\/span>)/.exec(html);
    assert.ok(output, "the output chip says what this build knows next to it");
    assert.match(output[1], /no result in this build/);

    const badge = /<span class="badge badge-evidence"[^>]*>([^<]*)<\/span>/.exec(html);
    assert.ok(badge, "the page badge");
    assert.doesNotMatch(badge[1], /^Tested in CI$/, "the page badge does not claim a test result its chips do not carry");
    assert.match(badge[1], /no result in this build/);
    assert.match(badge[0], /data-result="not-run"/);
  });
}

test("with a passing result attached, the chip and the page badge say Tested and passed", () => {
  const recipe = RECIPES[0];
  const test = `examples/cookbook/${recipe}/index.test.mjs`;
  const evidence = {
    schema: "omega-docs-evidence/1",
    sha: "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d",
    dirty: false,
    ci: true,
    runners: { "node --test": { entries: 1, passed: 1, failed: 0 } },
    results: [{ file: test, runner: "node --test", pass: true }]
  };
  const html = render(recipe, evidence);
  assert.match(html, /<(span|a) class="code-chip code-tested" data-evidence="passed"[^>]*>Passed in CI · node --test · 1a2b3c4<\/\1>/);
  assert.match(html, /<span class="badge badge-evidence" data-evidence="ci"[^>]*>Tested in CI<\/span>/);
  assert.doesNotMatch(html, /data-result="not-run"/);
});

test("a heading's evidence badge matches the chips in its own section", () => {
  const markdown = [
    "# Page",
    "",
    "<!-- evidence: ci-replay -->",
    "## Tested section",
    "",
    "<!-- include: examples/cookbook/01-first-agent/index.mjs#L10-L12 -->",
    "```js",
    ...readFileSync(path.join(REAL_ROOT, "examples", "cookbook", "01-first-agent", "index.mjs"), "utf8").split("\n").slice(9, 12),
    "```",
    "",
    "<!-- evidence: ci -->",
    "## A section with no code",
    "",
    "Text.",
    ""
  ].join("\n");
  const sourceResolver = (kind, target) => `${REPO}/blob/dev/${target}`;
  const html = renderMarkdown(markdown, { repoRoot: REAL_ROOT, stamp: createStamp(null), sourceResolver, linkResolver: (href) => href }).html;
  const badges = [...html.matchAll(/<span class="badge badge-evidence"[^>]*>[^<]*<\/span>/g)].map((match) => match[0]);
  assert.equal(badges.length, 2);
  assert.match(badges[0], /data-evidence="ci-replay" data-result="not-run"[^>]*>Runs in CI against fixture responses · no result in this build</);
  assert.match(badges[1], /data-evidence="ci"[^>]*>Tested in CI</, "a section with no chip keeps its badge as written");
});
