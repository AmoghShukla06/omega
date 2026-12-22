/**
 * a broken `#anchor` in an llms file (llms.txt, llms-full.txt and its parts, the section
 * indexes, the map) fails the default docs check, not only `--release`. Every other llms-contract
 * finding stays a warning on a default run (A4 E13.8).
 *
 *   node --test scripts/docs/gates/llms-anchor-default.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { a4Tree, checkEnv, findings } from "./_fixture-a4.mjs";
import { checkLlms } from "./llms-contract.mjs";
import { BASE_URL } from "./_site.mjs";

const PAGES = [
  { slug: "index", sourcePath: "docs/public-docs/index.md", headings: [{ id: "start-here" }] },
  { slug: "how-to/retry", sourcePath: "docs/public-docs/how-to/retry.md", headings: [{ id: "steps" }], article: '<p><a id="raw-target"></a></p>' }
];

/** Findings of checkLlms on `files`, as `code file key severity`. */
function severities(files) {
  const site = { baseUrl: BASE_URL, pages: PAGES, bySlug: new Map(PAGES.map((page) => [page.slug, page])), files: Object.keys(files), file: (relative) => files[relative] ?? null, groups: [] };
  const context = { note: () => {}, pageByFile: new Map() };
  const found = [];
  checkLlms(site, context, (file, _line, code, _message, detail) => found.push(`${code} ${file} ${detail.key} ${detail.severity ?? "error"}`));
  return found;
}

test("llms-contract: an unresolved anchor in llms.txt or an llms-full part is an error; the other findings stay warnings", () => {
  const files = {
    "index.md": "# Home\n",
    "how-to/retry.md": "# Retry\n",
    "llms.txt": `# Omega\n\n## Start here\n\n- [Home](${BASE_URL}/index.md)\n- [Retry](${BASE_URL}/how-to/retry.md#no-such-heading): Use when a call fails. [ci]\n`,
    "llms-full-start-here-2.txt": `# Omega\n\n# Retry\n\nURL: ${BASE_URL}/how-to/retry.md\n\nSee [steps](${BASE_URL}/how-to/retry.md#steps), [raw](${BASE_URL}/how-to/retry.md#raw-target) and [gone](${BASE_URL}/index.md#nowhere).\n`
  };
  const found = severities(files);
  assert.ok(found.includes(`llms-anchor-unresolved docs/public-docs/site/emit/llms.mjs llms.txt->how-to/retry.md#no-such-heading error`), found.join("\n"));
  assert.ok(found.includes(`llms-anchor-unresolved docs/public-docs/how-to/retry.md llms-full-start-here-2.txt->index.md#nowhere error`), found.join("\n"));
  assert.ok(!found.some((line) => /#(?:steps|raw-target) /.test(line)), "a heading or a raw anchor resolves");
  const others = found.filter((line) => !line.startsWith("llms-anchor-unresolved "));
  assert.ok(others.length > 0, "the fixture has other findings");
  for (const line of others) assert.ok(line.endsWith(" warning"), `still a warning: ${line}`);
});

test("check-public-docs (default, no --release): a planted broken llms.txt anchor fails the run; without it the run passes", (t) => {
  const rules = (anchor) =>
    ["# Rules for coding agents", "", `- Retry a failed model call with retryModel. [Retry](../how-to/retry.md${anchor})`, ""].join("\n");
  const broken = checkEnv(a4Tree(t, { "docs/public-docs/_agents/rules.md": rules("#no-such-heading") }), ["--only", "llms-contract"]);
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  const failing = broken.json.violations.filter((entry) => entry.check === "llms-contract").map((entry) => `${entry.code} ${entry.detail.key}`).sort();
  // The rule is copied into llms.txt and OMEGA-RULES.md; each copy's broken anchor fails the run.
  assert.deepEqual(failing, ["llms-anchor-unresolved OMEGA-RULES.md->how-to/retry.md#no-such-heading", "llms-anchor-unresolved llms.txt->how-to/retry.md#no-such-heading"], broken.stdout);

  const clean = checkEnv(a4Tree(t, { "docs/public-docs/_agents/rules.md": rules("") }), ["--only", "llms-contract"]);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.deepEqual(clean.json.violations, []);
  assert.ok(!findings(clean, "llms-contract").some(([, code]) => code === "llms-anchor-unresolved"));
});
