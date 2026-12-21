/**
 * The "#" self-link on a heading, for a keyboard reader (r5, spec row 1).
 *
 *   - On :focus-visible the anchor shows at full opacity with the site focus ring, in light
 *     and dark (the ring is var(--accent), which both themes set), with no fade to wait for.
 *   - Hover shows it as before.
 *   - Its accessible name is "Link to section: <heading text>": the page script
 *     (assets/js/55-link-names.js) names each anchor from its heading, so a screen reader's
 *     list of links tells the sections apart.
 *
 *   node --test docs/public-docs/site/tests/heading-anchor-focus.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const css = (name) => readFileSync(path.join(SITE, "assets", "css", name), "utf8");
const ARTICLE = css("50-article.css");
const BASE = css("10-base.css");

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

const FOCUS = "article h1 .anchor:focus-visible,article h2 .anchor:focus-visible,article h3 .anchor:focus-visible,article h4 .anchor:focus-visible";

test("a focused heading anchor shows at full opacity with the site focus ring, at once", () => {
  const focused = rule(ARTICLE, FOCUS);
  assert.equal(focused.opacity, "1");
  assert.equal(focused.outline, "2px solid var(--accent)", "the site ring (10-base.css :focus-visible)");
  assert.notEqual(focused.color, "var(--border)", "the glyph is drawn in a readable colour, not the border colour");
  const resting = rule(ARTICLE, "article h1 .anchor,article h2 .anchor,article h3 .anchor,article h4 .anchor");
  assert.equal(resting.opacity, "0", "an unfocused anchor stays out of the way");
  assert.equal(resting.transition, undefined, "no fade: the anchor is visible in the frame focus lands");
  assert.equal(rule(ARTICLE, "article h1:hover .anchor,article h2:hover .anchor,article h3:hover .anchor,article h4:hover .anchor").opacity, "1", "hover shows it, as before");
  // var(--accent) is set in the light theme and in each dark-theme block.
  assert.ok((BASE.match(/--accent:#[0-9a-f]{6}/g) ?? []).length >= 2, "both themes set --accent");
});

/** A heading `<hN>` holding its anchor, as blocks/heading.mjs writes it, as far as the script reads it. */
function heading(text) {
  const anchor = { className: "anchor", attributes: { "aria-label": "Link to this section" }, textContent: "#" };
  anchor.setAttribute = (name, value) => (anchor.attributes[name] = value);
  anchor.parentNode = { textContent: `#${text}`, nextSibling: null };
  return anchor;
}

/** Run the names script against `elements`, keyed by the selector it asks for. */
function runNames(bySelector) {
  const source = readFileSync(path.join(SITE, "assets", "js", "55-link-names.js"), "utf8");
  const asked = [];
  const document = {
    querySelectorAll(selector) {
      asked.push(selector);
      return selector
        .split(",")
        .map((part) => part.trim())
        .flatMap((part) => bySelector[part] ?? []);
    }
  };
  vm.runInNewContext(source, { document });
  return asked;
}

test("the page script names each heading anchor after its heading", () => {
  const anchors = [heading("When to use"), heading("Run it"), heading("What the test checks")];
  const asked = runNames({ ".anchor": anchors });
  assert.ok(asked.some((selector) => selector.split(",").map((part) => part.trim()).includes(".anchor")), `selectors asked: ${asked}`);
  assert.deepEqual(
    anchors.map((anchor) => anchor.attributes["aria-label"]),
    ["Link to section: When to use", "Link to section: Run it", "Link to section: What the test checks"]
  );
});
