/**
 * A recipe output block, as cookbook pages write it under its command (r5, spec row 2).
 *
 * An output block says what "Checked in CI" means in visible text under it, so no status is
 * explained by a `title=` tooltip alone. (The line's one visible "Checks:" group under the
 * command block is not carried: it extends highlight/_frame.mjs evidenceHtml, the
 * `<p class="code-evidence">` line, which this tree does not have.)
 *
 * Which build runs recipe tests: none of the builds the README documents runs a test. The chip
 * reads the `--evidence` file of a test run. CI's docs job (.github/workflows/ci.yml) runs
 * `pnpm docs:cookbooks --results` and `pnpm docs:snippets --results`, collects them with
 * scripts/docs/evidence/collect.mjs and builds with `pnpm docs:site --evidence`, so that build's
 * chips say "Passed in CI · runner · sha"; a build without `--evidence` says "no result in this build".
 *
 *   node --test docs/public-docs/site/tests/code-checks-group.test.mjs
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdown } from "../markdown.mjs";

const REPO = "https://github.com/future-agi/omega";
const BLOB = `${REPO}/blob/dev`;
const TEST = "examples/cookbook/01-hello/index.test.mjs";
const sourceResolver = (_kind, target) => `${BLOB}/${target}`;
const notRun = { chip: (test) => ({ state: "not-run", text: "Not run in this build", title: `CI runs ${test}; this build carries no test results` }) };
const passed = { chip: (test) => ({ state: "passed", text: "Passed in CI · docs:cookbooks · 1a2b3c4", title: `${test} passed in CI (docs:cookbooks) at 1a2b3c4d5e6f` }) };

const FENCE = "```";
const PAIR = [
  `<!-- verified-by: ${TEST} -->`,
  `${FENCE}bash`,
  "node examples/cookbook/01-hello/index.mjs",
  FENCE,
  "",
  "<!-- output-of: node examples/cookbook/01-hello/index.mjs -->",
  `${FENCE}text`,
  "3",
  FENCE,
  ""
].join("\n");

const OUTPUT_LINE = "Output: compared in CI (CI runs the command and fails when its output differs from the block below).";

/** The code blocks of a rendered page, in order. */
const blocks = (html) => html.split(/(?=<div class="code-block)/).filter((part) => part.startsWith('<div class="code-block'));

test("an output block on its own explains Checked in CI in visible text", () => {
  const { html } = renderMarkdown(["<!-- output-of: node x.mjs -->", `${FENCE}text`, "ok", FENCE, ""].join("\n"), { stamp: notRun });
  assert.match(html, /<span class="code-chip code-checked"[^>]*>Checked in CI<\/span>/);
  assert.match(html, /<\/pre><p class="code-check-note">Checked in CI: CI runs this command and fails when its output differs from this block\.<\/p><\/div>/);
});

test("no status is explained by title= alone", () => {
  const pages = [
    renderMarkdown(PAIR, { sourceResolver, stamp: notRun }).html,
    renderMarkdown(PAIR, { sourceResolver, stamp: passed, repoPublic: true }).html,
    renderMarkdown(["<!-- output-of: node x.mjs -->", `${FENCE}text`, "ok", FENCE, ""].join("\n"), {}).html,
    renderMarkdown([`<!-- include: ${TEST.replace(".test", "")}#L1-L1 -->`, `${FENCE}js`, "const a = 1;", FENCE, ""].join("\n"), { sourceResolver, stamp: notRun }).html
  ];
  for (const html of pages) {
    for (const block of blocks(html)) {
      for (const chip of block.matchAll(/<span class="code-chip [^"]*"[^>]*>/g)) {
        assert.match(chip[0], /title="/, "each chip keeps its tooltip");
        assert.ok(
          /<p class="code-(?:evidence|check-note)"/.test(block) || /code-checked/.test(chip[0]),
          `a chip with a visible explanation in its block: ${block.slice(0, 300)}`
        );
      }
    }
    // An output chip is explained by the group above it or by its own note.
    const outputs = blocks(html).filter((block) => block.includes("code-checked"));
    for (const output of outputs) {
      assert.ok(/class="code-check-note"/.test(output) || html.includes(OUTPUT_LINE), "Checked in CI has visible text");
    }
  }
});
