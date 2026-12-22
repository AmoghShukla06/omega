/**
 * and llms.txt may link each section's index (`llms-<tab>.txt`, or its parts)
 * instead of listing pages. A page is in llms when llms.txt lists it, or a section index llms.txt
 * links outside code lists it; a section index llms.txt does not link counts for no page.
 *
 *   node --test scripts/docs/gates/orphans-llms-sections.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { BASE_URL } from "./_site.mjs";
import { indexGaps } from "./orphans.mjs";

const codes = (gaps, slug) => gaps.of({ slug }).map((gap) => gap.code);

test("orphans: a page listed by a section index llms.txt links is in llms", () => {
  const files = {
    "sitemap.xml": `<urlset>${["a", "b", "c", "d"].map((slug) => `<url><loc>${BASE_URL}/${slug}.html</loc></url>`).join("")}</urlset>`,
    "llms.txt": [
      "## Start",
      "",
      `Index: [llms-start.txt](${BASE_URL}/llms-start.txt) (1 page), [llms-start-2.txt](${BASE_URL}/llms-start-2.txt) (1 page) · Full text: [llms-full-start.txt](${BASE_URL}/llms-full-start.txt)`,
      "",
      "## Learn",
      "",
      `- [D](${BASE_URL}/d.md): Use when d. [ci]`,
      ""
    ].join("\n"),
    "llms-start.txt": `# Docs: Start\n\n## Start\n\n- [A](${BASE_URL}/a.md): Use when a. [ci]\n`,
    "llms-start-2.txt": `# Docs: Start\n\n## Start\n\n- [B](${BASE_URL}/b.md): Use when b. [ci]\n`,
    // Written, but llms.txt links it nowhere: a reader of llms.txt does not reach c.
    "llms-other.txt": `# Docs: Other\n\n- [C](${BASE_URL}/c.md): Use when c. [ci]\n`,
    "search-index.json": JSON.stringify(["a", "b", "c", "d"].map((slug) => ({ u: `${slug}.html` })))
  };
  const gaps = indexGaps({ baseUrl: BASE_URL, more: [], file: (relative) => files[relative] ?? null });
  assert.deepEqual(codes(gaps, "a"), []);
  assert.deepEqual(codes(gaps, "b"), []);
  assert.deepEqual(codes(gaps, "d"), []);
  assert.deepEqual(codes(gaps, "c"), ["orphan-not-in-llms"]);
});

test("orphans: links to the full text, the map or a page twin are not section indexes", () => {
  const files = {
    "llms.txt": `## Start\n\nFull text: [llms-full-start.txt](${BASE_URL}/llms-full-start.txt), [llms-map.txt](${BASE_URL}/llms-map.txt)\n`,
    "llms-full-start.txt": `# Docs\n\n- [A](${BASE_URL}/a.md): Use when a. [ci]\n`,
    "llms-map.txt": `# Map\n\n- [A](${BASE_URL}/a.md)\n`,
    "search-index.json": JSON.stringify([{ u: "a.html" }])
  };
  const gaps = indexGaps({ baseUrl: BASE_URL, more: [], file: (relative) => files[relative] ?? null });
  assert.deepEqual(codes(gaps, "a"), ["orphan-not-in-llms"]);
});

const SLUG = "how-to/retry";
const ENTRY = `- [Retry](${SLUG}.md): Use when a call fails. [how-to]\n`;
const SECTION = "llms-how-to.txt";
const LINK = `[How-to index](${SECTION})`;
const MISSING = [{ code: "orphan-not-in-llms", key: "llms", message: `neither llms.txt nor a section index it links lists ${SLUG}.md` }];

function llmsGaps(index, sections = {}) {
  const files = { "llms.txt": `# Omega\n\n## How-to\n\n${index}\n`, ...sections };
  return indexGaps({ baseUrl: BASE_URL, more: [], file: (relative) => files[relative] ?? null })
    .of({ slug: SLUG }).filter((gap) => gap.code === "orphan-not-in-llms");
}

test("orphans: a listing in a linked section index or part counts", () => {
  for (const name of [SECTION, "llms-how-to-2.txt", "llms-how-to-part-2.txt"]) {
    const href = name === SECTION ? name : `${BASE_URL}/${name}`;
    assert.deepEqual(llmsGaps(`See [the section index](<${href}>).`, { [name]: ENTRY }), [], name);
  }
});

test("orphans: a listing in an unlinked section index does not count", () => {
  assert.deepEqual(llmsGaps(LINK, { [SECTION]: "# How-to\n", "llms-how-to-2.txt": ENTRY }), MISSING);
});

test("orphans: section index links inside code spans or fenced blocks do not count", () => {
  for (const index of [`See \`${LINK}\`.`, `\`\`\`md\n${LINK}\n\`\`\``]) {
    assert.deepEqual(llmsGaps(index, { [SECTION]: ENTRY }), MISSING, index);
  }
});

test("orphans: a page absent from both indexes is reported", () => {
  assert.deepEqual(llmsGaps(LINK, { [SECTION]: "- [Install](install.md)\n" }), MISSING);
});
