// r7 (test support, ships nothing): records the spans that c24b2111's REAL secret read returns on every r6
// adversary case (cases.mjs, FAMILIES) and on the fuzz set (floor-fuzz.mjs), as digests per chunk of cases, in the
// fixture of untrusted-tool-result-screen-base-floor.test.ts. No secret value and no text is written.
//
// usage: node base-floor-fixture.mjs <BASE root, a c24b2111 checkout with its dependencies installed and built> <out.json>
// The fixture records the git commit and tree of the BASE root (`rev`, `tree`). The script refuses a root whose tracked
// files differ from that commit, and compiles packages/core of that checkout afresh (its tsc and tsconfig, into a
// scratch directory it deletes after), so the code it reads is built from the recorded rev, not a dist left by an
// earlier build. `secretRegions` is module-private in that build, so the script writes a copy of
// untrusted-tool-result-screen.js beside it with one export line appended and imports it.
import { execFileSync } from "node:child_process";
import { copyFileSync, appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FAMILIES, cases } from "./cases.mjs";
import { CHUNK, FUZZ, caseLine, chunkDigest, fuzzCases } from "./floor-fuzz.mjs";

const [root, out] = process.argv.slice(2);
if (root === undefined || out === undefined)
  throw new Error("usage: node base-floor-fixture.mjs <BASE root> <out.json>");
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
const rev = git("rev-parse", "HEAD");
const tree = git("rev-parse", "HEAD^{tree}");
const changed = git("status", "--porcelain", "--untracked-files=no");
if (changed !== "")
  throw new Error(`the BASE root's tracked files differ from ${rev}:\n${changed}`);
const core = join(root, "packages", "core");
const dist = join(core, ".ome82-fixture-build");
rmSync(dist, { recursive: true, force: true });
let secretRegions;
try {
  // The package's own tsc, as its build runs it (from packages/core).
  const tsc = join(core, "node_modules", ".bin", "tsc");
  execFileSync(
    tsc,
    [
      "-p",
      "tsconfig.json",
      "--outDir",
      dist,
      "--declaration",
      "false",
      "--declarationMap",
      "false",
      "--sourceMap",
      "false",
    ],
    { cwd: core, stdio: "inherit" },
  );
  const copy = join(dist, "__ome82-export.js");
  copyFileSync(join(dist, "untrusted-tool-result-screen.js"), copy);
  appendFileSync(copy, "\nexport { secretRegions as __ome82SecretRegions };\n");
  ({ __ome82SecretRegions: secretRegions } = await import(pathToFileURL(copy).href));
} finally {
  rmSync(dist, { recursive: true, force: true });
}

/** Digests per chunk of `CHUNK` cases of one run, and its case count. */
function record(run) {
  const chunks = [];
  let lines = [];
  let count = 0;
  for (const c of run) {
    lines.push(caseLine(c.id, secretRegions(c.text, c.around)));
    count += 1;
    if (lines.length === CHUNK) {
      chunks.push(chunkDigest(lines));
      lines = [];
    }
  }
  if (lines.length > 0) chunks.push(chunkDigest(lines));
  return { count, chunks };
}

const around = (c) =>
  c.needleStart >= 0 ? [{ start: c.needleStart, end: c.needleStart + c.needle.length }] : [];
const fixture = {
  base: "c24b2111",
  rev,
  tree,
  chunk: CHUNK,
  families: [],
  fuzz: undefined,
  total: 0,
};
for (const { family, seed, n } of FAMILIES) {
  const run = record(
    (function* () {
      for (const c of cases(family, seed, n)) yield { id: c.id, text: c.text, around: around(c) };
    })(),
  );
  fixture.families.push({ family, seed, n, ...run });
  fixture.total += run.count;
}
const fuzz = record(fuzzCases(FUZZ.seed, FUZZ.n));
fixture.fuzz = { seed: FUZZ.seed, n: FUZZ.n, ...fuzz };
fixture.total += fuzz.count;
writeFileSync(out, `${JSON.stringify(fixture, null, 1)}\n`);
console.log(
  JSON.stringify({
    rev,
    tree,
    total: fixture.total,
    adversary: fixture.total - fuzz.count,
    fuzz: fuzz.count,
  }),
);
