/**
 * when one line per page does not fit llms.txt, the root index links each section's
 * index file (or each of its parts) with its page count, and lists no page itself. Every page
 * is reachable from llms.txt through its section's index, and adding pages to one section
 * changes no other section's block in llms.txt.
 *
 *   node --test docs/public-docs/site/tests/llms-root-sections.test.mjs
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { CAPS } from "../emit/_llms.mjs";
import { BASE_TREE, build, makeFixture } from "./_fixture.mjs";

const ABSOLUTE = "https://docs.example.com/omega";
const META = "<!-- page: type=how-to status=ready evidence=ci requires=hosted applies-to=sdk,cli -->";
const LONG = "Configure documentation workspaces and review exported guides ".repeat(9).trimEnd();
const rel = (href) => href.replace(`${ABSOLUTE}/`, "");
const isSectionIndex = (name) => /^llms-[\w-]+\.txt$/.test(name) && !/^llms-(?:full|small|map|omega)/.test(name);

/** A site with `guideCount` long-titled guides in one tab and `recipeCount` long-titled recipes in another. */
async function site(t, guideCount, recipeCount = 3) {
  const overrides = Object.fromEntries(Object.keys(BASE_TREE).map((file) => [file, null]));
  const guides = Array.from({ length: guideCount }, (_, i) => `guides/guide-${i + 1}`);
  for (const [i, slug] of guides.entries()) overrides[`docs/public-docs/${slug}.md`] = `# Guide ${i + 1} — ${LONG}\n${META}\n\nThis guide explains how to configure a workspace.\n`;
  const recipes = Array.from({ length: recipeCount }, (_, i) => `recipes/recipe-${i + 1}`);
  for (const [i, slug] of recipes.entries()) overrides[`docs/public-docs/${slug}.md`] = `# Recipe ${i + 1} — ${LONG}\n${META}\n\nA recipe for one documentation task.\n`;
  overrides["docs/public-docs/index.md"] = `# Welcome\n${META}\n\nBrowse the documentation guides by topic.\n`;
  const fixture = await makeFixture(t, overrides);
  const nav = [
    { tab: "Start", title: "Overview", items: ["index"] },
    { tab: "Recipes", title: "Recipes", items: recipes },
    { tab: "Guides", title: "Configuration", items: guides.slice(0, Math.ceil(guideCount / 2)) },
    { tab: "Guides", title: "Publishing", items: guides.slice(Math.ceil(guideCount / 2)) }
  ];
  const result = await build(fixture, { nav, includes: [], baseUrl: ABSOLUTE });
  assert.ok(result.written, JSON.stringify(result.problems));
  const output = (file) => readFile(path.join(fixture.out, file), "utf8");
  return { output, slugs: ["index", ...recipes, ...guides] };
}

/** `## <heading>` blocks of a file, by heading. */
function sections(text) {
  const out = new Map();
  let current = null;
  for (const line of text.split("\n")) {
    const heading = /^## (.+)$/.exec(line);
    if (heading) {
      current = heading[1];
      out.set(current, []);
    } else if (current) out.get(current).push(line);
  }
  return new Map([...out].map(([key, lines]) => [key, lines.join("\n").trim()]));
}

test("llms.txt over its cap links each section's index with its page count and lists no page", async (t) => {
  const { output, slugs } = await site(t, 95);
  const index = await output("llms.txt");
  assert.ok(Buffer.byteLength(index, "utf8") <= CAPS["llms.txt"], `${Buffer.byteLength(index, "utf8")} bytes`);
  const pageLines = index.split("\n").filter((line) => /^- \[(?:[^\]\\]|\\.)+\]\(\S+\.md\)/.test(line));
  assert.deepEqual(pageLines, [], "llms.txt lists no page line when one line per page does not fit");
  assert.doesNotMatch(index, /more pages?:/, "no truncated page list");

  const blocks = sections(index);
  const expected = { Start: 1, Recipes: 3, Guides: 95 };
  for (const [title, total] of Object.entries(expected)) {
    const block = blocks.get(title);
    assert.ok(block, `llms.txt has a ## ${title} section`);
    const links = [...block.matchAll(/\[(llms-(?!full)[\w-]+\.txt)\]\(([^)]+)\) \((\d+) pages?\)/g)];
    assert.ok(links.length > 0, `## ${title} links its index with a page count:\n${block}`);
    assert.equal(links.reduce((sum, match) => sum + Number(match[3]), 0), total, `## ${title} counts every page of the section`);
    for (const match of links) {
      const listed = [...(await output(rel(match[2]))).matchAll(/^- \[(?:[^\]\\]|\\.)+\]\((\S+?\.md)\)/gm)];
      assert.equal(listed.length, Number(match[3]), `${match[1]} lists the ${match[3]} pages llms.txt counts`);
    }
  }

  // Every page is reachable from llms.txt through a section index it links, exactly once.
  const reached = new Map();
  const linked = [...index.matchAll(/\]\((\S+?)\)/g)].map((match) => rel(match[1])).filter(isSectionIndex);
  for (const file of new Set(linked)) {
    for (const match of (await output(file)).matchAll(/^- \[(?:[^\]\\]|\\.)+\]\((\S+?\.md)\)/gm)) {
      const twin = rel(match[1]);
      reached.set(twin, (reached.get(twin) ?? 0) + 1);
    }
  }
  for (const slug of slugs) assert.equal(reached.get(`${slug}.md`), 1, `${slug}.md is reachable once from llms.txt`);
});

test("adding pages to one section changes no other section's block in llms.txt", async (t) => {
  // Both sites are over the cap with titles alone; only the Guides section grows.
  const small = sections(await (await site(t, 60, 50)).output("llms.txt"));
  const large = sections(await (await site(t, 160, 50)).output("llms.txt"));
  assert.equal(large.get("Start"), small.get("Start"));
  assert.equal(large.get("Recipes"), small.get("Recipes"));
  assert.match(large.get("Recipes"), /\[llms-recipes\.txt\]\([^)]+\) \(50 pages\)/);
});
