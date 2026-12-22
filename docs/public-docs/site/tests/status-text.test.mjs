/**
 * The code block's status reads as status text, not as a control (r5, spec row 3).
 *
 * "Not run in this build", "Passed in CI · …" and "Checked in CI" are words about the block:
 * no pill shape, no fill and no border. The Ask button beside them keeps its pill, so the two
 * look different side by side. "Checked in CI" is a span with no tab stop and no hover state;
 * the Tested chip stays the block's link to its test (an <a>, with its hover), because this
 * tree has no separate "View test source" link to carry it.
 *
 *   node --test docs/public-docs/site/tests/status-text.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { headHtml } from "../highlight/_frame.mjs";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const css = (name) => readFileSync(path.join(SITE, "assets", "css", name), "utf8");
const FRAME = css("62-code-frame.css");
const ACTIONS = css("87-actions.css");
const CONTRAST = css("92-contrast.css");

/** The declarations of the rule whose selector list is exactly `selector`. */
function rule(text, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, "m").exec(text);
  assert.ok(match, `a rule for ${selector}`);
  return Object.fromEntries(
    match[1]
      .split(";")
      .map((declaration) => declaration.trim())
      .filter(Boolean)
      .map((declaration) => [declaration.slice(0, declaration.indexOf(":")).trim(), declaration.slice(declaration.indexOf(":") + 1).trim()])
  );
}

test("the Checked in CI status chip is a span with no tab stop and no button or link role", () => {
  const heads = [
    headHtml({ language: "text", title: null, include: null, tested: null, output: { command: "node x.mjs", cwd: null } })
  ];
  for (const head of heads) {
    const chips = [...head.matchAll(/<(\w+) class="code-chip[^"]*"[^>]*>/g)];
    assert.equal(chips.length, 1, head);
    for (const [tag, name] of chips.map((match) => [match[0], match[1]])) {
      assert.equal(name, "span");
      assert.doesNotMatch(tag, /tabindex=/);
      assert.doesNotMatch(tag, /role="(?:button|link)"/);
    }
  }
});

test("the status has no pill, fill or pointer, and Checked in CI no hover; Ask keeps its pill", () => {
  const chip = rule(FRAME, ".code-chip");
  const ask = rule(ACTIONS, ".ask");
  assert.equal(chip["border-radius"], "0");
  assert.equal(chip.border, "0");
  assert.equal(chip.background, "none");
  assert.equal(chip.cursor, "default");
  assert.equal(ask["border-radius"], "999px", "Ask is still a pill");
  assert.notEqual(chip["border-radius"], ask["border-radius"]);
  assert.notEqual(chip.background, ask.background);
  // a.code-tested:hover stays: the Tested chip is the block's link to its test.
  for (const text of [FRAME, ACTIONS, css("10-base.css"), css("50-article.css")]) {
    assert.doesNotMatch(text, /\.code-(?:chip|checked)[^{,]*:hover/, "no hover state on a status");
  }
  // Forced colours: a status keeps no box, which would draw it as a control again.
  const forced = /@media \(forced-colors:active\)\{([\s\S]*?)\n\}/.exec(CONTRAST)[1];
  const boxed = /^\s*([^{]+)\{border:1px solid CanvasText\}/m.exec(forced)[1].split(",").map((selector) => selector.trim());
  assert.ok(boxed.includes(".ask"), "Ask keeps its border in forced colours");
  assert.ok(!boxed.includes(".code-chip"), "a status chip draws no box in forced colours");
});
