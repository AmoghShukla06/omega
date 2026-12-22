/**
 * The llms tree on a large site (round 2): section indexes cut into documented parts
 * with every lead whole, a page-to-part map for the full text, and llms.txt sized by sections
 * (not pages), so adding pages grows only their section's index.
 *
 *   node --test docs/public-docs/site/tests/llms-split-r2.test.mjs
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { CAPS } from "../emit/_llms.mjs";
import { llmsFiles } from "../emit/llms.mjs";
import { loadTwinHooks } from "../emit/_twin.mjs";
import { BASE_TREE, build, makeFixture } from "./_fixture.mjs";

const META = "<!-- page: type=how-to status=ready evidence=ci applies-to=sdk,cli -->";
const isSectionIndex = (name) => /^llms-[\w-]+\.txt$/.test(name) && !/^llms-(?:full|small|map|omega)/.test(name);
const pageLines = (text) => [...text.matchAll(/^- \[((?:[^\]\\]|\\.)+)\]\(([^)\s]+\.md)\)(?::\s*(.*))?$/gm)].map((match) => ({ title: match[1], href: match[2], rest: match[3] ?? "" }));

/** A lead of about 230 characters that names its page, so a cut one is easy to see. */
const leadOf = (n) =>
  `Guide ${n} explains how to configure the documentation workspace number ${n}, review the exported guides, publish them to the team, ` +
  `and keep every reviewer in step with the release notes and the change log of workspace ${n}.`;

/** A site with one Start page and `count` guides in one Guides tab (two sidebar groups). */
async function bigSite(t, count, { title = (n) => `Guide ${n}: configure workspace ${n}` } = {}) {
  const overrides = Object.fromEntries(Object.keys(BASE_TREE).map((file) => [file, null]));
  const guides = Array.from({ length: count }, (_, i) => `guides/guide-${i + 1}`);
  guides.forEach((slug, i) => {
    overrides[`docs/public-docs/${slug}.md`] = `# ${title(i + 1)}\n${META}\n\n${leadOf(i + 1)}\n\n## Steps\n\n${"Run the step and read its output. ".repeat(20)}\n`;
  });
  overrides["docs/public-docs/index.md"] = `# Welcome\n${META}\n\nBrowse the documentation guides by topic.\n`;
  const fixture = await makeFixture(t, overrides);
  const half = Math.ceil(count / 2);
  const nav = [
    { tab: "Start", title: "Overview", items: ["index"] },
    { tab: "Guides", title: "Configuration", items: guides.slice(0, half) },
    { tab: "Guides", title: "Publishing", items: guides.slice(half) }
  ];
  const result = await build(fixture, { nav, includes: [] });
  assert.ok(result.written, JSON.stringify(result.problems));
  const site = (baseUrl = "") => ({
    ...result,
    repoRoot: fixture.root,
    config: { baseUrl, repoUrl: "https://github.com/future-agi/omega", repoRef: "dev", docVersion: "v" },
    shell: { siteTitle: "Omega Developer Docs", groups: result.groups },
    gate: null,
    result: {}
  });
  return { fixture, result, guides, site };
}

test("section index over the cap: written as llms-<tab>-N parts under the cap, every page once with its whole lead, linked from the section index and llms.txt", async (t) => {
  const { fixture, guides } = await bigSite(t, 260);
  const names = (await readdir(fixture.out)).filter(isSectionIndex).sort();
  const parts = names.filter((name) => /^llms-guides(?:-\d+)?\.txt$/.test(name));
  assert.ok(parts.length >= 2, `the Guides index is in parts: ${names.join(", ")}`);
  assert.ok(parts.includes("llms-guides-2.txt"), parts.join(", "));
  const read = (name) => readFile(path.join(fixture.out, name), "utf8");
  const seen = new Map();
  for (const name of parts) {
    const text = await read(name);
    assert.ok(Buffer.byteLength(text) <= CAPS["llms.txt"], `${name} is ${Buffer.byteLength(text)} bytes`);
    assert.doesNotMatch(text, /…/, `${name} cuts no lead`);
    // Each part names every part, so an agent in one part can reach the rest.
    for (const other of parts) assert.ok(text.includes(`[${other}](${other})`), `${name} links ${other}`);
    for (const line of pageLines(text)) {
      const n = Number(/guide-(\d+)\.md$/.exec(line.href)?.[1]);
      if (!n) continue;
      seen.set(line.href, (seen.get(line.href) ?? 0) + 1);
      assert.ok(line.rest.startsWith(leadOf(n)), `${line.href} keeps its whole lead in ${name}: ${line.rest.slice(0, 80)}`);
    }
  }
  for (const slug of guides) assert.equal(seen.get(`${slug}.md`), 1, `${slug} is listed once across the parts`);
  const index = await read("llms.txt");
  for (const name of parts) assert.ok(index.includes(`](${name})`), `llms.txt links ${name}`);
});

test("page-to-part map: llms-full.txt maps every page to the one full-text part that holds it", async (t) => {
  const { site } = await bigSite(t, 60);
  await loadTwinHooks();
  const caps = { ...CAPS };
  t.after(() => Object.assign(CAPS, caps));
  CAPS.fullSection = 20 * 1024; // small parts: the Guides full text runs to several
  CAPS.fullSite = 20 * 1024; // the site is over one file: llms-full.txt is the map
  const files = llmsFiles(site());
  const fullParts = Object.keys(files).filter((name) => /^llms-full-guides(?:-\d+)?\.txt$/.test(name));
  assert.ok(fullParts.length >= 3, fullParts.join(", "));
  const map = files["llms-full.txt"];
  // Map entries: `- [Title](page.md): [llms-full-<tab>[-N].txt](…)`.
  const entries = [...map.matchAll(/^- \[(?:[^\]\\]|\\.)+\]\(([^)\s]+\.md)\)[^\n]*?\[(llms-full-[\w-]+\.txt)\]\(\2\)/gm)].map((match) => ({ page: match[1], part: match[2] }));
  const pages = site().sequence.map((page) => `${page.slug}.md`);
  assert.deepEqual(entries.map((entry) => entry.page).sort(), [...pages].sort(), "the map lists every page exactly once");
  for (const { page, part } of entries) {
    assert.ok(files[part], `${part} is written`);
    assert.ok(files[part].includes(`\nURL: ${page}\n`), `${part} holds ${page}`);
    const others = fullParts.filter((name) => name !== part && files[name].includes(`\nURL: ${page}\n`));
    assert.deepEqual(others, [], `only ${part} holds ${page}`);
  }
});

test("headroom: 20 more pages in one section leave llms.txt the same size, and every index file stays under its cap", async (t) => {
  const before = await bigSite(t, 240);
  const after = await bigSite(t, 260);
  const read = (fixture, name) => readFile(path.join(fixture.out, name), "utf8");
  const sizeBefore = Buffer.byteLength(await read(before.fixture, "llms.txt"));
  const sizeAfter = Buffer.byteLength(await read(after.fixture, "llms.txt"));
  assert.equal(sizeAfter, sizeBefore, "llms.txt lists sections and their index files, not pages");
  assert.ok(sizeAfter <= CAPS["llms.txt"] * 0.5, `llms.txt (${sizeAfter} bytes) is well under its ${CAPS["llms.txt"]}-byte cap`);
  for (const fixture of [before.fixture, after.fixture]) {
    const { agentOutputs } = JSON.parse(await read(fixture, "docs-quality.json"));
    for (const [name, { bytes, cap }] of Object.entries(agentOutputs.files)) {
      if (cap) assert.ok(bytes <= cap, `${name} is ${bytes} bytes, over its ${cap}-byte cap`);
    }
  }
  // llms.txt lists no page of a section that does not fit it: the section indexes do, once each.
  const index = await read(after.fixture, "llms.txt");
  assert.deepEqual(pageLines(index).filter((line) => /guide-\d+\.md$/.test(line.href)), []);
  assert.match(index, /\n## Guides\n/);
});

test("the cap is written as the real number of bytes (51,200), in llms.txt's note and in no rounded KB form", async (t) => {
  const { fixture } = await bigSite(t, 260);
  const index = await readFile(path.join(fixture.out, "llms.txt"), "utf8");
  assert.doesNotMatch(index, /\b50 KB\b/);
  assert.match(index, /51,200 bytes/);
});
