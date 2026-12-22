/**
 * Each code block's controls name the block they act on (r7, item 3).
 *
 * A page with five code blocks used to offer five buttons named "Copy code": a screen reader's
 * list of controls could not tell them apart. The built page names each block after its file
 * (its title, or its first line when it has neither) and carries that name in the title bar,
 * where assets/js/75-control-names.js gives it to the block's Copy and Ask buttons; no two
 * controls on a page share a name. tests/controls.e2e.mjs checks the names in the browser.
 *
 *   node --test docs/public-docs/site/tests/control-names.test.mjs
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { build, FENCE, makeFixture, read } from "./_fixture.mjs";

const PAGE = [
  "# Agents",
  "",
  "<!-- include: examples/cookbook/01-hello/index.mjs#L1-L2 -->",
  `${FENCE}js`,
  "const one = 1;",
  "const two = 2;",
  FENCE,
  "",
  "<!-- include: examples/cookbook/01-hello/index.mjs#L2-L3 -->",
  `${FENCE}js`,
  "const two = 2;",
  "console.log(one + two);",
  FENCE,
  "",
  `${FENCE}ts title="agent.ts"`,
  "const a = 1;",
  FENCE,
  "",
  `${FENCE}sh`,
  "pnpm add @omega/sdk",
  FENCE,
  "",
  `${FENCE}sh`,
  "pnpm add @omega/sdk",
  FENCE,
  ""
].join("\n");

for (const repoPublic of [false, true]) {
  test(`mode ${repoPublic ? "B" : "A"}: every Copy control names its block, and no two share a name`, async (t) => {
    const fixture = await makeFixture(t, { "docs/public-docs/guides/agents.md": PAGE });
    const result = await build(fixture, { repoPublic });
    assert.equal(result.ok, true, JSON.stringify(result.problems));
    const html = await read(fixture, "guides/agents");

    // Each block's name, which assets/js/75-control-names.js gives its Copy and Ask buttons.
    const blocks = [...html.matchAll(/<div class="code-head">((?:(?!<\/div>).)*)<\/div>(<button class="copy"[^>]*>)?/g)];
    assert.equal(blocks.length, 5);
    for (const [, head, copy] of blocks) assert.ok(copy && head.endsWith("</span>"), "every block here has a Copy button");
    const copies = blocks.map(([, head]) => /<span class="code-name" data-name="([^"]*)" hidden><\/span>$/.exec(head)?.[1]).map((name) => `Copy code: ${name}`);
    assert.deepEqual(copies, [
      "Copy code: examples/cookbook/01-hello/index.mjs L1–L2",
      "Copy code: examples/cookbook/01-hello/index.mjs L2–L3",
      "Copy code: agent.ts",
      "Copy code: sh, pnpm add @omega/sdk",
      "Copy code: sh, pnpm add @omega/sdk (2)"
    ]);

    assert.equal(new Set(copies).size, copies.length, `names repeat: ${copies.join(" | ")}`);
  });
}
