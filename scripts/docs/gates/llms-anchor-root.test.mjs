/**
 * an `#anchor` on a link to the site root (`<base>/#x`, `./#x`) names the home page,
 * and a bare `#x` inside a page's block of an llms-full part names that page. Both are checked
 * like any other llms anchor: an unresolved one is an llms-anchor-unresolved error, so it fails
 * the default docs check, not only `--release`.
 *
 *   node --test scripts/docs/gates/llms-anchor-root.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { a4Tree, checkEnv } from "./_fixture-a4.mjs";
import { checkLlms } from "./llms-contract.mjs";
import { BASE_URL } from "./_site.mjs";

const PAGES = [
  { slug: "index", sourcePath: "docs/public-docs/index.md", headings: [{ id: "start-here" }] },
  { slug: "how-to/retry", sourcePath: "docs/public-docs/how-to/retry.md", headings: [{ id: "steps" }] }
];

/** llms-anchor-unresolved findings of checkLlms on `files`, as `file key severity`. */
function anchorFindings(files) {
  const site = { baseUrl: BASE_URL, pages: PAGES, bySlug: new Map(PAGES.map((page) => [page.slug, page])), files: Object.keys(files), file: (relative) => files[relative] ?? null, groups: [] };
  const found = [];
  checkLlms(site, { note: () => {}, pageByFile: new Map() }, (file, _line, code, _message, detail) => {
    if (code === "llms-anchor-unresolved") found.push(`${file} ${detail.key} ${detail.severity ?? "error"}`);
  });
  return found.sort();
}

const llmsTxt = (links) => `# Omega\n\n## Start here\n\n- [Home](${BASE_URL}/index.md): Use when you start. [ci]\n\n${links}\n`;

test("llms-contract: an anchor on a link to the site root is checked against the home page", () => {
  const files = {
    "index.md": "# Home\n",
    "how-to/retry.md": "# Retry\n",
    "llms.txt": llmsTxt(`See [home](${BASE_URL}/#nowhere), [here](./#gone), [start](${BASE_URL}/#start-here) and [top](./#start-here).`)
  };
  assert.deepEqual(anchorFindings(files), [
    "docs/public-docs/site/emit/llms.mjs llms.txt->index.md#gone error",
    "docs/public-docs/site/emit/llms.mjs llms.txt->index.md#nowhere error"
  ]);
});

test("llms-contract: a bare #anchor in an llms-full part is checked against the page whose block holds it", () => {
  const files = {
    "index.md": "# Home\n",
    "how-to/retry.md": "# Retry\n",
    "llms.txt": llmsTxt(""),
    "llms-full-start-here-2.txt": `# Omega\n\n# Retry\n\nURL: ${BASE_URL}/how-to/retry.md\n\nSee [steps](#steps) and [gone](#no-such-step).\n`
  };
  assert.deepEqual(anchorFindings(files), ["docs/public-docs/how-to/retry.md llms-full-start-here-2.txt->how-to/retry.md#no-such-step error"]);
});

test("check-public-docs (default, no --release): a broken anchor on a site-root link in llms.txt fails the run", (t) => {
  const rules = (href) => ["# Rules for coding agents", "", `- Start from the home page. [Home](${href})`, ""].join("\n");
  const broken = checkEnv(a4Tree(t, { "docs/public-docs/_agents/rules.md": rules(`${BASE_URL}/#no-such-heading`) }), ["--only", "llms-contract"]);
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  const failing = broken.json.violations.filter((entry) => entry.code === "llms-anchor-unresolved").map((entry) => entry.detail.key).sort();
  assert.deepEqual(failing, ["OMEGA-RULES.md->index.md#no-such-heading", "llms.txt->index.md#no-such-heading"], broken.stdout);

  const clean = checkEnv(a4Tree(t, { "docs/public-docs/_agents/rules.md": rules(`${BASE_URL}/`) }), ["--only", "llms-contract"]);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.deepEqual(clean.json.violations, []);
});
