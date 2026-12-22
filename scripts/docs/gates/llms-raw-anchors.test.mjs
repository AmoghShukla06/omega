/**
 * a link in an llms file resolves its `#anchor` against every link target of the page
 * it names: its headings, and its raw `<a id>` and `<span id>` anchors. A link in one part of a
 * section's full text (`llms-full-<tab>.txt`) to a page whose block sits in another part
 * (`llms-full-<tab>-2.txt`) resolves against that page, wherever its block is.
 *
 *   node --test scripts/docs/gates/llms-raw-anchors.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { a4Tree, checkEnv, findings } from "./_fixture-a4.mjs";
import { checkLlms } from "./llms-contract.mjs";
import { BASE_URL } from "./_site.mjs";

const MODEL = `<h1 id="model">Model</h1>\n<p>Valid time.</p>\n<a id="source-graphiti-temporal-fields"></a>\n<details><summary>Source</summary><p>Evidence.</p></details>\n<p>Inline <span id="inline-claim">claim</span>.</p>\n<pre><code>&lt;a id="in-code"&gt;&lt;/a&gt;</code></pre>`;
const PAGES = [
  { slug: "reference/memory/00-index", sourcePath: "docs/memory/00-index.md", headings: [{ id: "index" }], article: "<h1 id=\"index\">Index</h1>" },
  { slug: "reference/memory/01-model", sourcePath: "docs/memory/01-model.md", headings: [{ id: "model" }], article: MODEL }
];

/** llms-anchor-unresolved findings when part 1 of a section's full text links `hrefs` (into part 2's page). */
function unresolved(hrefs, pages = PAGES) {
  const files = {
    "reference/memory/00-index.md": "# Index\n",
    "reference/memory/01-model.md": "# Model\n",
    "llms-full-reference.txt": [
      "# Omega: Reference",
      "",
      "---",
      "",
      "# Index",
      "",
      `URL: ${BASE_URL}/reference/memory/00-index.md`,
      "",
      ...hrefs.map((href) => `See [the claim](${BASE_URL}/reference/memory/01-model.md${href}).`),
      "",
      `Continued in [llms-full-reference-2.txt](${BASE_URL}/llms-full-reference-2.txt).`,
      ""
    ].join("\n"),
    "llms-full-reference-2.txt": ["# Omega: Reference (part 2 of 2)", "", "---", "", "# Model", "", `URL: ${BASE_URL}/reference/memory/01-model.md`, "", '<a id="source-graphiti-temporal-fields"></a>', ""].join("\n")
  };
  const site = { baseUrl: BASE_URL, pages, bySlug: new Map(pages.map((page) => [page.slug, page])), files: Object.keys(files), file: (relative) => files[relative] ?? null, groups: [] };
  const found = [];
  checkLlms(site, { note: () => {}, pageByFile: new Map() }, (file, _line, code, _message, detail) => {
    if (code === "llms-anchor-unresolved") found.push([file, detail.key]);
  });
  return found;
}

test("llms-contract: an <a id> or <span id> anchor on the named page is a link target, from another full-text part", () => {
  assert.deepEqual(unresolved(["#source-graphiti-temporal-fields", "#inline-claim", "#model"]), []);
});

test("llms-contract: an anchor the page does not hold, or one shown only inside code, is unresolved", () => {
  assert.deepEqual(unresolved(["#no-such-anchor", "#in-code"]), [
    ["docs/memory/00-index.md", "llms-full-reference.txt->reference/memory/01-model.md#no-such-anchor"],
    ["docs/memory/00-index.md", "llms-full-reference.txt->reference/memory/01-model.md#in-code"]
  ]);
});

test("llms-contract: the built site's raw anchors resolve links in the llms files (fixture build)", (t) => {
  const root = a4Tree(t, {
    "docs/public-docs/how-to/claims.md": [
      "# Claims with sources",
      "",
      "Use when a claim cites its source.",
      "",
      "Retries back off ([Source](#source-backoff)).",
      "",
      '<a id="source-backoff"></a>',
      "<details><summary>Source</summary>",
      "",
      "The retry helper.",
      "",
      "</details>",
      ""
    ].join("\n"),
    "docs/public-docs/how-to/cites.md": "# Cite a claim\n\nUse when you cite a claim.\n\nSee [the back-off claim](claims.md#source-backoff).\n"
  });
  const result = checkEnv(root, ["--only", "llms-contract"]);
  const anchors = findings(result, "llms-contract").filter(([, code]) => code === "llms-anchor-unresolved");
  assert.deepEqual(anchors, []);
});
