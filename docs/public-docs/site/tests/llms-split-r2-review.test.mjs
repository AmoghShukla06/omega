/**
 * The llms tree's file names and sizes in the corners the round 2 review found:
 * tab slugs whose numbered part names clash, a sections-only llms.txt with many groups, and a
 * lead sentence over 300 characters.
 *
 *   node --test docs/public-docs/site/tests/llms-split-r2-review.test.mjs
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { CAPS } from "../emit/_llms.mjs";
import { llmsFiles } from "../emit/llms.mjs";
import { loadTwinHooks } from "../emit/_twin.mjs";
import { BASE_TREE, build, makeFixture } from "./_fixture.mjs";

const META = "<!-- page: type=how-to status=ready evidence=ci applies-to=sdk -->";
const isSectionIndex = (name) => /^llms-[\w-]+\.txt$/.test(name) && !/^llms-(?:full|small|map|omega)/.test(name);
const twins = (text) => [...text.matchAll(/^- \[(?:[^\]\\]|\\.)+\]\(([^)\s]+\.md)\)/gm)].map((match) => match[1]);

/** Build `pages` (`{ slug: markdown }`) with `nav`; returns the build and a site for llmsFiles. */
async function siteOf(t, pages, nav) {
  const overrides = Object.fromEntries(Object.keys(BASE_TREE).map((file) => [file, null]));
  for (const [slug, text] of Object.entries(pages)) overrides[`docs/public-docs/${slug}.md`] = text;
  const fixture = await makeFixture(t, overrides);
  const result = await build(fixture, { nav, includes: [] });
  assert.ok(result.written, JSON.stringify(result.problems));
  const site = () => ({
    ...result,
    repoRoot: fixture.root,
    config: { baseUrl: "", repoUrl: "https://github.com/future-agi/omega", repoRef: "dev", docVersion: "v" },
    shell: { siteTitle: "Omega Developer Docs", groups: result.groups },
    gate: null,
    result: {}
  });
  return { fixture, result, site };
}

const page = (n, words = 40) => `# Page ${n}\n${META}\n\nPage ${n} explains one task of the workspace in a sentence.\n\n${"Read the output of the step. ".repeat(words)}\n`;

/** Three tabs whose slugs make `guides-2` and `guides-part-2` both primary index names. */
async function clashingTabs(t) {
  const pages = { index: page(0) };
  const guides = Array.from({ length: 40 }, (_, i) => `guides/g-${i + 1}`);
  for (const [i, slug] of guides.entries()) pages[slug] = page(i + 1);
  pages["two/index"] = page(101);
  pages["part-two/index"] = page(102);
  const nav = [
    { tab: "Start", title: "Overview", items: ["index"] },
    { tab: "Guides", title: "All guides", items: guides },
    { tab: "Guides 2", title: "More", items: ["two/index"] },
    { tab: "Guides Part 2", title: "Even more", items: ["part-two/index"] }
  ];
  return siteOf(t, pages, nav);
}

test("index parts never take another tab's index name: every page in exactly one linked section index", async (t) => {
  const { site } = await clashingTabs(t);
  await loadTwinHooks();
  const caps = { ...CAPS };
  t.after(() => Object.assign(CAPS, caps));
  CAPS["llms.txt"] = 3 * 1024; // the Guides index runs to several parts
  const files = llmsFiles(site());
  const indexes = Object.keys(files).filter(isSectionIndex);
  assert.ok(indexes.filter((name) => name.startsWith("llms-guides-")).length >= 3, indexes.join(", "));
  const counts = new Map();
  for (const name of indexes) for (const twin of twins(files[name])) counts.set(twin, (counts.get(twin) ?? 0) + 1);
  for (const { slug } of site().sequence) assert.equal(counts.get(`${slug}.md`), 1, `${slug} is listed once across ${indexes.join(", ")}`);
});

test("full-text parts never take another tab's full-text name: every page in exactly one full-text file, and the map names it", async (t) => {
  const { site } = await clashingTabs(t);
  await loadTwinHooks();
  const caps = { ...CAPS };
  t.after(() => Object.assign(CAPS, caps));
  CAPS.fullSection = 8 * 1024; // the Guides full text runs to several parts
  CAPS.fullSite = 8 * 1024; // llms-full.txt is the map
  const files = llmsFiles(site());
  const full = Object.keys(files).filter((name) => /^llms-full-.+\.txt$/.test(name));
  assert.ok(full.filter((name) => name.startsWith("llms-full-guides-")).length >= 3, full.join(", "));
  for (const { slug } of site().sequence) {
    const holders = full.filter((name) => files[name].includes(`\nURL: ${slug}.md\n`));
    assert.equal(holders.length, 1, `${slug}.md is in ${holders.join(", ") || "no file"}`);
    assert.ok(files["llms-full.txt"].includes(`](${slug}.md): [${holders[0]}](${holders[0]})`), `the map names ${holders[0]} for ${slug}`);
  }
});

test("a sections-only llms.txt with hundreds of sidebar groups stays under its cap", async (t) => {
  const pages = { index: page(0, 1) };
  const nav = [{ tab: "Start", title: "Overview", items: ["index"] }];
  for (let i = 1; i <= 400; i += 1) {
    pages[`topics/t-${i}`] = `# Topic ${i}\n${META}\n\nTopic ${i} explains how one team configures, reviews, publishes and archives its documentation workspace, and how it keeps every reviewer in step with the release notes.\n`;
    nav.push({ tab: "Topics", title: `Topic group ${i} on configuring, reviewing, publishing and archiving the documentation workspaces of every team in the company`, items: [`topics/t-${i}`] });
  }
  const { fixture } = await siteOf(t, pages, nav);
  const index = await readFile(path.join(fixture.out, "llms.txt"), "utf8");
  t.diagnostic(`llms.txt: ${Buffer.byteLength(index)} bytes, ${(index.match(/^Groups: /gm) ?? []).length} Groups lines`);
  assert.ok(Buffer.byteLength(index) <= CAPS["llms.txt"], `llms.txt is ${Buffer.byteLength(index)} bytes`);
  const names = (await readdir(fixture.out)).filter(isSectionIndex);
  const listed = new Set();
  for (const name of names) if (index.includes(`](${name})`)) for (const twin of twins(await readFile(path.join(fixture.out, name), "utf8"))) listed.add(twin);
  for (let i = 1; i <= 400; i += 1) assert.ok(listed.has(`topics/t-${i}.md`), `topics/t-${i} is in a section index llms.txt links`);
});

test("a lead sentence over 300 characters is whole in its section index", async (t) => {
  const long = `This page explains ${"how to configure, review and publish a documentation workspace, ".repeat(6)}and how to keep it current.`;
  assert.ok(long.length > 300);
  const { fixture } = await siteOf(t, { index: page(0), "guides/long": `# Long lead\n${META}\n\n${long}\n` }, [
    { tab: "Start", title: "Overview", items: ["index"] },
    { tab: "Guides", title: "Guides", items: ["guides/long"] }
  ]);
  const text = await readFile(path.join(fixture.out, "llms-guides.txt"), "utf8");
  assert.ok(text.includes(`- [Long lead](guides/long.md): ${long} [how-to]`), text);
});
