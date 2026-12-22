/**
 * A link that opens a new tab says so (r7, item 4).
 *
 * Every `target="_blank"` link carries visually hidden "(opens in a new tab)" text, drawn by
 * CSS so the page markup and its snapshots keep their bytes; a link whose name is an
 * aria-label (the code title link, the header's GitHub button) says it in its label or in an
 * aria-describedby hint instead. tests/controls.e2e.mjs checks the computed names in Chromium.
 *
 *   node --test docs/public-docs/site/tests/new-tab.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { REAL_ROOT } from "./_fixture.mjs";

const SITE = path.join(REAL_ROOT, "docs", "public-docs", "site");
const read = (...parts) => readFileSync(path.join(SITE, ...parts), "utf8");

test("CSS gives every new-tab link visually hidden text that says so", () => {
  const css = read("assets", "css", "10-base.css");
  const rule = /a\[target="_blank"\]::after\{([^}]*)\}/.exec(css);
  assert.ok(rule, "a rule for a[target=\"_blank\"]::after in 10-base.css");
  assert.match(rule[1], /content:" \(opens in a new tab\)"/);
  for (const hidden of ["position:absolute", "width:1px", "height:1px", "overflow:hidden", "white-space:nowrap"]) assert.ok(rule[1].includes(hidden), `${hidden}: hidden on screen`);
});

test("a new-tab link named by aria-label says so in its label or a description", () => {
  assert.match(read("shell", "_header.mjs"), /target="_blank" rel="noopener noreferrer" aria-label="Omega on GitHub, opens in a new tab"/);
  const script = read("assets", "js", "75-control-names.js");
  assert.match(script, /a\[target=_blank\]\[aria-label\]/);
  assert.match(script, /aria-describedby/);
  assert.match(script, /opens in a new tab/);
});
