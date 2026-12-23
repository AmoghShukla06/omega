// `omega --version` and `omega -v` are answered by the bin (index.ts) itself, before the CLI's module graph loads
// (#12848, startup slice 1). Every case starts a real bin from dist as its own process.
//
// "No full graph" is proved without timing: the bin and its three static imports (GATE-CT-004: they import nothing) are
// copied, alone, into a scratch package that has no cli-main.js and no node_modules. `--version` there must still
// answer. `--help` there must fail naming cli-main.js: that control shows the copy really lacks the graph, and that
// every other command still loads it. A resolve-hook recorder (`--import`) is not used: a preload is foreign code in
// the process, and for it the bin takes the full path on purpose (see "every other invocation" below), so a hook would
// watch a different path from the one an operator gets.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const CLI = path.join(DIST, "index.js");
/** The bin and its static imports, which are Node builtins and these three files (GATE-CT-004). */
const BIN_FILES = [
  "index.js",
  "quiet-sqlite-warning.js",
  "startup-progress.js",
  "broken-pipe.js",
  "closed-terminal.js",
] as const;
const TIMEOUT_MS = 120_000;

let scratch = "";

beforeAll(() => {
  expect(existsSync(CLI), `build @omega/cli and its dependencies first: ${CLI}`).toBe(true);
  scratch = mkdtempSync(path.join(tmpdir(), "omega-version-fast-path-"));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** No NODE_OPTIONS and no OMEGA_ALLOW_INTRINSIC_MUTATION; a scratch HOME and TMPDIR. */
function plainEnv(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: scratch, TMPDIR: scratch, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", ...extra };
}

function start(bin: string, args: readonly string[], options: { readonly env?: Record<string, string>; readonly nodeArgs?: readonly string[] } = {}): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [...(options.nodeArgs ?? []), bin, ...args], {
    cwd: scratch,
    encoding: "utf8",
    timeout: 90_000,
    env: options.env ?? plainEnv()
  });
}

/**
 * Copies the bin alone into `<scratch>/<name>/<binDir>/`, writes each of `manifests` (a path under `<scratch>/<name>`
 * to its package.json content), and returns the copied bin's path.
 */
function isolatedBin(name: string, binDir: string, manifests: Readonly<Record<string, object>>): string {
  const root = path.join(scratch, name);
  const dir = path.join(root, binDir);
  mkdirSync(dir, { recursive: true });
  for (const file of BIN_FILES) copyFileSync(path.join(DIST, file), path.join(dir, file));
  for (const [relative, manifest] of Object.entries(manifests)) writeFileSync(path.join(root, relative), JSON.stringify(manifest));
  return path.join(dir, "index.js");
}

/** The workspace layout: dist/index.js, with the package.json one folder up. */
function distLayoutBin(): string {
  return isolatedBin("dist-layout", "dist", { "package.json": { name: "@omega/cli", version: "9.8.7-isolated", type: "module" } });
}

describe("omega --version answers without loading the CLI's module graph", () => {
  for (const flag of ["--version", "-v"] as const) {
    it(`${flag} answers from a copy of the bin alone (no cli-main.js, no node_modules): the package version, exit 0, nothing on stderr`, () => {
      const run = start(distLayoutBin(), [flag]);
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe("9.8.7-isolated\n");
      expect(run.status).toBe(0);
    }, TIMEOUT_MS);
  }

  it("the control: --help from the same copy fails naming cli-main.js, so the copy lacks the graph and --help still loads it", () => {
    const run = start(distLayoutBin(), ["--help"]);
    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr.includes("cli-main.js"), run.stderr).toBe(true);
  }, TIMEOUT_MS);

  it("in the bundle layout (the entry beside its own package.json, cli-main one folder down in chunks/) it reads the entry's own package.json, the file cli-main reads there", () => {
    const bin = isolatedBin("bundle-layout", "bundle", {
      "package.json": { name: "parent-folder", version: "0.0.0-parent", type: "module" },
      "bundle/package.json": { name: "@omega/cli", version: "5.4.3-own", type: "module" }
    });
    const run = start(bin, ["--version"]);
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("5.4.3-own\n");
    expect(run.status).toBe(0);
  }, TIMEOUT_MS);

  it("with no version in either package.json it prints 0.0.0-dev, as cli-main does", () => {
    const bin = isolatedBin("no-version", "dist", { "package.json": { name: "@omega/cli", type: "module" } });
    const run = start(bin, ["-v"]);
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("0.0.0-dev\n");
    expect(run.status).toBe(0);
  }, TIMEOUT_MS);
});

describe("every other invocation takes the full path (the copy fails on the missing cli-main.js)", () => {
  const cases: readonly (readonly [string, () => { readonly args: readonly string[]; readonly env?: Record<string, string>; readonly nodeArgs?: readonly string[] }])[] = [
    ["--version with another argument", () => ({ args: ["--version", "--json"] })],
    ["-v with another argument", () => ({ args: ["-v", "extra"] })],
    ["the word form, version", () => ({ args: ["version"] })],
    ["a preload (--import): foreign code in the process gets the freeze and the exit-time mask", () => {
      const preload = path.join(scratch, "noop-preload.mjs");
      writeFileSync(preload, "export {};\n");
      return { args: ["--version"], nodeArgs: ["--import", pathToFileURL(preload).href] };
    }],
    ["NODE_OPTIONS set", () => ({ args: ["--version"], env: plainEnv({ NODE_OPTIONS: "--no-deprecation" }) })],
    ["OMEGA_ALLOW_INTRINSIC_MUTATION=1, whose warning the full path writes on stderr", () => ({ args: ["--version"], env: plainEnv({ OMEGA_ALLOW_INTRINSIC_MUTATION: "1" }) })],
    ["OMEGA_ALLOW_INTRINSIC_MUTATION set to a value that is not 1, which the full path reports on stderr", () => ({ args: ["-v"], env: plainEnv({ OMEGA_ALLOW_INTRINSIC_MUTATION: "yes" }) })]
  ];
  for (const [label, build] of cases) {
    it(label, () => {
      const { args, ...options } = build();
      const run = start(distLayoutBin(), args, options);
      expect(run.status).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr.includes("cli-main.js"), run.stderr).toBe(true);
    }, TIMEOUT_MS);
  }
});

describe("the built bin's --version bytes are the full path's", () => {
  const manifest = JSON.parse(readFileSync(path.join(DIST, "..", "package.json"), "utf8")) as { readonly version: string };
  for (const flag of ["--version", "-v"] as const) {
    it(`node dist/index.js ${flag} prints what omega version (the full path) prints, with the same exit code`, () => {
      const fast = start(CLI, [flag]);
      const full = start(CLI, ["version"]);
      expect(full.status, full.stderr).toBe(0);
      expect(fast.status, fast.stderr).toBe(0);
      expect(fast.stdout).toBe(full.stdout);
      expect(fast.stderr).toBe(full.stderr);
      expect(fast.stdout).toBe(`${manifest.version}\n`);
    }, TIMEOUT_MS);
  }
});

describe("omega --version start-up time", () => {
  // A generous bound so a loaded CI host does not flake; the target on the rig is 500 ms (2012 ms before this slice).
  // The repository has no slow-test or environment gate for timing tests, so this runs with the rest.
  it("the median of 5 spawns of node dist/index.js --version is under 800 ms", () => {
    const elapsed: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const started = performance.now();
      const run = start(CLI, ["--version"]);
      elapsed.push(performance.now() - started);
      expect(run.status, run.stderr).toBe(0);
    }
    const median = [...elapsed].sort((a, b) => a - b)[2] ?? Number.POSITIVE_INFINITY;
    expect(median, `spawns took ${elapsed.map((ms) => ms.toFixed(0)).join(", ")} ms`).toBeLessThan(800);
  }, TIMEOUT_MS);
});
