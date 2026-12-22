/**
 * One link style for every repository link a code block carries, and an underline on prose
 * links (r5, spec row 6).
 *
 *   - Mode B (`--repo-public`): the title link, "View test source" and each Verified by link
 *     share one rule: the text colour, underlined, the accent on hover. The title keeps its
 *     contrast (--fg on --bg-code, 16.4:1 in the light theme).
 *   - A link in prose (a paragraph, a list item, a table cell) is underlined, so it does not
 *     rely on colour alone.
 *
 *   node --test docs/public-docs/site/tests/repo-link-style.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build, makeFixture, read } from "./_fixture.mjs";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const css = (name) => readFileSync(path.join(SITE, "assets", "css", name), "utf8");
const FRAME = css("62-code-frame.css");
const ARTICLE = css("50-article.css");
const BASE = css("10-base.css");

const REPO_LINKS = [".code-head .code-source a", ".code-test-link", ".code-block>.code-source a"];

/** A selector list split at its top-level commas (a comma inside `:where(...)` stays). */
function splitSelectors(list) {
  const selectors = [""];
  let depth = 0;
  for (const char of list) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) selectors.push("");
    else selectors[selectors.length - 1] += char;
  }
  return selectors.map((selector) => selector.trim());
}

/** Every rule in `text` as [selectors, declarations]. */
function rules(text) {
  return [...text.replace(/\/\*[^]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => [
    splitSelectors(match[1]),
    Object.fromEntries(
      match[2]
        .split(";")
        .map((declaration) => declaration.trim())
        .filter(Boolean)
        .map((declaration) => [declaration.slice(0, declaration.indexOf(":")).trim(), declaration.slice(declaration.indexOf(":") + 1).trim()])
    )
  ]);
}

/** The one rule whose selector list is exactly `selectors`, in any order. */
function ruleFor(text, selectors) {
  const found = rules(text).filter(([list]) => list.length === selectors.length && selectors.every((selector) => list.includes(selector)));
  assert.equal(found.length, 1, `one rule for ${selectors.join(",")}`);
  return found[0][1];
}

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test("mode B: the title link, View test source and Verified by links share one underlined link style", () => {
  const shared = ruleFor(FRAME, REPO_LINKS);
  assert.equal(shared.color, "var(--fg)");
  assert.equal(shared["text-decoration"], "underline");
  assert.equal(shared["text-underline-offset"], "2px");
  assert.equal(ruleFor(FRAME, REPO_LINKS.map((selector) => `${selector}:hover`)).color, "var(--accent)");
  // No other rule gives one of the three its own colour or decoration.
  for (const [list, declarations] of rules(FRAME)) {
    if (list.length === REPO_LINKS.length) continue;
    for (const selector of list.filter((one) => REPO_LINKS.includes(one) || REPO_LINKS.includes(one.replace(/:hover$/, "")))) {
      assert.ok(!("color" in declarations) || declarations.color === "var(--fg)", `${selector} keeps the shared colour`);
      assert.ok(!("text-decoration" in declarations) || declarations["text-decoration"] === "underline", `${selector} keeps the underline`);
    }
  }
});

test("the title keeps its contrast: --fg on --bg-code is at least 16.4:1 in the light theme", () => {
  const fg = /--fg:(#[0-9a-f]{6})/.exec(BASE)[1];
  const bg = /--bg-code:(#[0-9a-f]{6})/.exec(BASE)[1];
  assert.ok(Math.round(contrast(fg, bg) * 10) / 10 >= 16.4, `${fg} on ${bg} is ${contrast(fg, bg).toFixed(2)}:1`);
});

test("a prose link is underlined, so colour is not its only cue", () => {
  const prose = rules(ARTICLE).find(([list]) => list.some((selector) => /^article :where\([^)]*\bp\b[^)]*\) a$/.test(selector)));
  assert.ok(prose, "50-article.css has a rule for links in prose");
  const selector = prose[0].find((one) => one.startsWith("article :where("));
  for (const element of ["p", "li", "td"]) assert.match(selector, new RegExp(`[(,]${element}[,)]`), `links in a ${element} are underlined`);
  assert.equal(prose[1]["text-decoration"], "underline");
  // A card in a list is a block link, not prose: it keeps no underline.
  const card = rules(css("85-blocks.css")).find(([list]) => list.length === 1 && list[0] === ".card");
  assert.equal(card?.[1]["text-decoration"], "none", "a card is not underlined");
});

test("a built mode-B block writes each kind of repository link where the shared rule reaches it", async (t) => {
  const fixture = await makeFixture(t);
  assert.equal((await build(fixture, { repoPublic: true })).ok, true);
  const html = await read(fixture, "cookbook/01-hello");
  assert.match(html, /<div class="code-head"><span class="code-source">Source: <a href="[^"]+"/, "the title link sits in the head's .code-source");
  assert.match(html, /<div class="code-block[^"]*"[^>]*>(?:(?!<div class="code-block).)*<div class="code-source">Verified by: <a href=/s, "a Verified by link sits in the block's own .code-source");
});
