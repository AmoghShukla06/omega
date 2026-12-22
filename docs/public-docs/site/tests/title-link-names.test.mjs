/**
 * What each build mode writes, said the same way in the README and --help, and a name for each
 * mode-B title link that a screen reader's link list can tell apart (r5, spec row 5).
 *
 *   - README and --help: mode A, the default, writes none of the edit, report and header and
 *     footer repository links mode B writes. No sentence says only a release build drops them.
 *   - Mode B: the page script (assets/js/55-link-names.js) names each title link
 *     "<path> lines <from>-<to>, source", so the three excerpts of one file on a cookbook page
 *     have three names. A whole-file include has no range: "<path>, source".
 *
 *   node --test docs/public-docs/site/tests/title-link-names.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { usage } from "../cli.mjs";
import { build, FENCE, makeFixture, read } from "./_fixture.mjs";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const README = readFileSync(path.join(SITE, "README.md"), "utf8");
const SCRIPT = readFileSync(path.join(SITE, "assets", "js", "55-link-names.js"), "utf8");

test("the README and --help say what each mode writes", () => {
  assert.ok(README.includes("| `--repo-public` | off | Mode B: the repository is public, so write the links that send readers to it (edit, report, the header and footer repository links)."), "the README names mode B at the flag");
  assert.ok(README.includes("Mode A, the default, writes none of those;"), "the README states mode A");
  assert.doesNotMatch(README, /a release build carries none/, "no sentence makes the default sound release-only");
  const help = usage({ repoUrl: "https://github.com/future-agi/omega", repoRef: "dev" }).replace(/\s+/g, " ");
  assert.match(help, /--repo-public mode B: /, "--help names mode B at the flag");
  assert.match(help, /Without it \(mode A, the default\) the builder writes none of those;/);
});

/** A title link in a mode-B title bar, as far as the script reads it. */
function titleLink(file, range) {
  const link = { className: "", textContent: file, attributes: {} };
  link.setAttribute = (name, value) => (link.attributes[name] = value);
  link.parentNode = { textContent: `Source: ${file}`, nextSibling: range ? { className: "code-range", textContent: range } : { className: "code-fill", textContent: "" } };
  return link;
}

function runNames(links) {
  const document = {
    querySelectorAll: (selector) =>
      selector
        .split(",")
        .map((part) => part.trim())
        .flatMap((part) => (part === ".code-head .code-source a" ? links : []))
  };
  vm.runInNewContext(SCRIPT, { document });
}

test("each mode-B title link's name adds its line range, so the names in a block and on a page differ", () => {
  const file = "examples/cookbook/01-first-agent/index.mjs";
  const links = [titleLink(file, "L10–L23"), titleLink(file, "L25–L40"), titleLink(file, "L42–L55"), titleLink("examples/x.mjs", null)];
  runNames(links);
  const names = links.map((link) => link.attributes["aria-label"]);
  assert.deepEqual(names, [
    `${file} lines 10-23, source`,
    `${file} lines 25-40, source`,
    `${file} lines 42-55, source`,
    "examples/x.mjs, source"
  ]);
  assert.equal(new Set(names).size, names.length, "unique names");
});

test("a built mode-B title bar has the shape the script reads: the link, then its range", async (t) => {
  const page = ["# Page", "", "<!-- include: examples/cookbook/01-hello/index.mjs#L1-L1 -->", `${FENCE}js`, "const one = 1;", FENCE, "", "<!-- include: examples/cookbook/01-hello/index.mjs#L2-L2 -->", `${FENCE}js`, "const two = 2;", FENCE, ""].join("\n");
  const fixture = await makeFixture(t, { "docs/public-docs/guides/agents.md": page });
  assert.equal((await build(fixture, { repoPublic: true })).ok, true);
  const html = await read(fixture, "guides/agents");
  const heads = [...html.matchAll(/<div class="code-head">(.*?)<\/div>/g)].map((match) => match[1]);
  assert.equal(heads.length, 2);
  const ranges = heads.map((head) => /<span class="code-source">Source: <a [^>]*>[^<]+<\/a><\/span><span class="code-range">([^<]+)<\/span>/.exec(head)?.[1]);
  assert.deepEqual(ranges, ["L1–L1", "L2–L2"], "each title link's parent is followed by its range");
});
