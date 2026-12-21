import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const script = path.join(here, "pack-cli.mjs");
// Imported inside each test, so a missing or broken script fails each test by name.
const load = () => import("./pack-cli.mjs");
const cliVersion = JSON.parse(readFileSync(path.join(repoRoot, "packages", "cli", "package.json"), "utf8")).version;
const bundleDir = path.join(repoRoot, "packages", "cli", "dist-bundle");

test("the plan builds the checkout, bundles the CLI and packs dist-bundle into the out folder", async () => {
  const { packCliPlan } = await load();
  const out = path.join(tmpdir(), "omega-pack-cli-plan");
  const plan = packCliPlan({ repoRoot, out, build: true, env: {} });
  assert.deepEqual(
    plan.steps.map((step) => step.display),
    [
      "pnpm install --frozen-lockfile",
      "pnpm -r --sort build",
      "node packages/cli/scripts/bundle.mjs",
      `npm pack --silent --pack-destination ${out}`
    ]
  );
  assert.deepEqual(plan.steps.map((step) => step.cwd), [repoRoot, repoRoot, repoRoot, bundleDir]);
  assert.equal(plan.tarball, path.join(out, `omega-cli-${cliVersion}.tgz`));
  assert.equal(plan.install, `npm install -g ${plan.tarball}`);
  assert.equal(plan.installPrefix, `npm install -g --prefix <dir> ${plan.tarball}`);
});

test("with build off, the plan only bundles and packs", async () => {
  const { packCliPlan } = await load();
  const out = path.join(tmpdir(), "omega-pack-cli-plan");
  const plan = packCliPlan({ repoRoot, out, build: false, env: {} });
  assert.deepEqual(
    plan.steps.map((step) => step.display),
    ["node packages/cli/scripts/bundle.mjs", `npm pack --silent --pack-destination ${out}`]
  );
});

test("the tarball name follows OMEGA_RELEASE_VERSION from the env it is given, as the bundle does", async () => {
  const { packCliPlan } = await load();
  const out = path.join(tmpdir(), "omega-pack-cli-plan");
  const plan = packCliPlan({ repoRoot, out, build: true, env: { OMEGA_RELEASE_VERSION: "9.8.7" } });
  assert.equal(plan.tarball, path.join(out, "omega-cli-9.8.7.tgz"));
});

test("npm's tarball file name for a scoped and an unscoped package", async () => {
  const { tarballFileName } = await load();
  assert.equal(tarballFileName("@omega/cli", "1.2.3"), "omega-cli-1.2.3.tgz");
  assert.equal(tarballFileName("omega", "1.2.3"), "omega-1.2.3.tgz");
});

test("a path with a space is quoted in the printed commands", async () => {
  const { packCliPlan } = await load();
  const plan = packCliPlan({ repoRoot, out: "/tmp/my packs", build: false, env: {} });
  assert.equal(plan.steps.at(-1).display, "npm pack --silent --pack-destination '/tmp/my packs'");
  assert.equal(plan.install, `npm install -g '/tmp/my packs/omega-cli-${cliVersion}.tgz'`);
});

test("arguments: a stray --, a relative --out against the caller's folder, --no-build and --dry-run", async () => {
  const { parsePackCliArgs } = await load();
  assert.deepEqual(parsePackCliArgs(["--", "--out", "packs", "--no-build"], { cwd: "/base", repoRoot }), {
    out: "/base/packs",
    build: false,
    dryRun: false
  });
  assert.deepEqual(parsePackCliArgs(["--dry-run"], { cwd: "/base", repoRoot }), {
    out: path.join(repoRoot, ".omega", "cli-pack"),
    build: true,
    dryRun: true
  });
  assert.throws(() => parsePackCliArgs(["--publish"], { cwd: "/base", repoRoot }), /unknown option/i);
});

test("--dry-run prints the steps, the log path, the tarball path and the install line, and writes nothing", () => {
  const parent = mkdtempSync(path.join(tmpdir(), "omega-pack-cli-dry-"));
  const out = path.join(parent, "out");
  try {
    const env = { ...process.env };
    delete env.OMEGA_RELEASE_VERSION;
    delete env.INIT_CWD;
    const result = spawnSync(process.execPath, [script, "--dry-run", "--out", out], { cwd: repoRoot, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const tarball = path.join(out, `omega-cli-${cliVersion}.tgz`);
    const lines = result.stdout.split("\n");
    for (const step of [
      "pnpm install --frozen-lockfile",
      "pnpm -r --sort build",
      "node packages/cli/scripts/bundle.mjs",
      `npm pack --silent --pack-destination ${out}`
    ]) {
      assert.ok(lines.some((line) => line.endsWith(step)), `the dry run lists: ${step}`);
    }
    assert.ok(lines.includes(`CLI tarball: ${tarball}`), result.stdout);
    assert.ok(lines.includes(`npm install -g ${tarball}`), result.stdout);
    assert.ok(lines.includes(`pack-cli: the steps' output is in ${path.join(out, "pack-cli.log")}`), result.stdout);
    assert.equal(existsSync(out), false, "a dry run creates no out folder");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("the root package.json runs the script as pnpm pack:cli", () => {
  const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(rootPkg.scripts["pack:cli"], "node scripts/pack-cli.mjs");
});

// A real run with a stand-in pnpm on PATH: steps 1 and 2 print the kind of output an install and a build print, on stdout and
// stderr; steps 3 and 4 run as they are (the bundle of this checkout's build, then npm pack of it). Needs a built checkout.
test("a run prints one short line per step, the log it names and, last, the install line; the steps' own output goes to that log", { timeout: 600_000 }, () => {
  const parent = mkdtempSync(path.join(tmpdir(), "omega-pack-cli-short-"));
  const out = path.join(parent, "out"), bin = path.join(parent, "bin");
  try {
    mkdirSync(bin);
    const noise = Array.from({ length: 40 }, (_, index) => `echo "STAND-IN-PNPM-OUT ${index + 1} $*"; echo "STAND-IN-PNPM-ERR ${index + 1}" >&2`).join("\n");
    writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\n${noise}\nexit 0\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` };
    delete env.OMEGA_RELEASE_VERSION;
    delete env.INIT_CWD;
    const result = spawnSync(process.execPath, [script, "--out", out], { cwd: repoRoot, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const lines = result.stdout.split("\n").filter((line) => line !== "");
    const tarball = path.join(out, `omega-cli-${cliVersion}.tgz`);
    assert.ok(lines.length <= 8, `at most 8 lines, got ${lines.length}:\n${result.stdout}`);
    for (let step = 1; step <= 4; step++) {
      assert.equal(lines.filter((line) => line.startsWith(`pack-cli: step ${step}/4 `)).length, 1, `one line for step ${step}:\n${result.stdout}`);
    }
    assert.equal(lines.at(-1), `npm install -g ${tarball}`, result.stdout);
    assert.ok(existsSync(tarball), "the tarball exists");
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /STAND-IN-PNPM/, "pnpm's output is not printed");
    const log = path.join(out, "pack-cli.log");
    assert.ok(lines.some((line) => line.includes(log)), `a line names the log ${log}:\n${result.stdout}`);
    const logged = readFileSync(log, "utf8");
    assert.match(logged, /STAND-IN-PNPM-OUT 40 install --frozen-lockfile/);
    assert.match(logged, /STAND-IN-PNPM-ERR 40/);
    assert.match(logged, /STAND-IN-PNPM-OUT 40 -r --sort build/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("the Installation page's pack:cli sample shows the version this checkout packs", () => {
  const page = readFileSync(path.join(repoRoot, "docs", "public-docs", "get-started", "installation.md"), "utf8");
  const start = page.indexOf('```text title="pnpm pack:cli --out /tmp/packs');
  assert.ok(start >= 0, "installation.md keeps the pnpm pack:cli sample block");
  const block = page.slice(start, page.indexOf("\n```", start + 3));
  const workspaceVersion = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
  const scriptLine = `> @future-agi/omega-workspace@${workspaceVersion} pack:cli `;
  assert.ok(block.split("\n").some((line) => line.startsWith(scriptLine)), `a line starts with ${scriptLine.trim()}:\n${block}`);
  assert.ok(block.includes(`CLI tarball: /tmp/packs/omega-cli-${cliVersion}.tgz\n`), `the tarball line names omega-cli-${cliVersion}.tgz`);
  assert.ok(block.includes(`npm install -g /tmp/packs/omega-cli-${cliVersion}.tgz`), `the install line names omega-cli-${cliVersion}.tgz`);
  assert.deepEqual([...block.matchAll(/\d+\.\d+\.\d+/g)].map((match) => match[0]).filter((v) => v !== cliVersion && v !== workspaceVersion), []);
});
