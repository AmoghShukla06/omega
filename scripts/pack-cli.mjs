#!/usr/bin/env node
// One command from a checkout to an installable omega CLI tarball:
//
//   pnpm pack:cli [--out <folder>] [--no-build] [--dry-run]
//   node scripts/pack-cli.mjs [--out <folder>] [--no-build] [--dry-run]
//
// It runs, from the repository root:
//   1. pnpm install --frozen-lockfile        (skipped with --no-build)
//   2. pnpm -r --sort build                  (skipped with --no-build)
//   3. node packages/cli/scripts/bundle.mjs  (the standalone bundle in packages/cli/dist-bundle, no workspace: deps)
//   4. npm pack of packages/cli/dist-bundle into --out (default <repo>/.omega/cli-pack)
// It prints one line per step; the steps' own output (pnpm's and npm's) goes to <out>/pack-cli.log, which a line names. It ends
// with the tarball path and, last, the line that installs it:
//   CLI tarball: <out>/omega-cli-<version>.tgz
//   npm install -g <out>/omega-cli-<version>.tgz
// A failed step prints the last lines of the log and the log's path. `npm pack` of packages/cli itself fails with EUNSUPPORTEDPROTOCOL, since its package.json names workspace:
// dependencies; the bundle's package.json names none. --dry-run prints the same lines and runs and writes nothing.
// A relative --out is taken from the folder the command was started in (pnpm passes it as INIT_CWD).
// Nothing here publishes anything. It uses node builtins only, so it runs before `pnpm install`.

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { npmCommand } from "./release/lib/npm.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The file in the out folder that keeps the steps' own output. */
export const PACK_CLI_LOG = "pack-cli.log";
/** The log lines a failed step prints. */
const FAILED_TAIL_LINES = 20;

export const PACK_CLI_USAGE = "usage: pnpm pack:cli [--out <folder>] [--no-build] [--dry-run]";

/** A word as a POSIX shell reads it: bare when it is plain, else single-quoted. */
function quote(word) {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The file name `npm pack` gives a package: `@scope/name` becomes `scope-name-<version>.tgz`. */
export function tarballFileName(name, version) {
  return `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
}

/** The command line arguments, with a stray `--` (from `pnpm pack:cli -- ...`) dropped. */
export function parsePackCliArgs(argv, { cwd, repoRoot = REPO_ROOT }) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv.filter((arg) => arg !== "--"),
      options: {
        out: { type: "string" },
        "no-build": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false }
      },
      strict: true,
      allowPositionals: false
    });
  } catch (error) {
    throw new Error(`pack-cli: unknown option or argument (${error.message})\n${PACK_CLI_USAGE}`);
  }
  const { values } = parsed;
  if (values.out !== undefined && values.out.trim() === "") throw new Error(`pack-cli: --out needs a folder\n${PACK_CLI_USAGE}`);
  return {
    out: values.out === undefined ? path.join(repoRoot, ".omega", "cli-pack") : path.resolve(cwd, values.out),
    build: !values["no-build"],
    dryRun: values["dry-run"]
  };
}

/**
 * The steps and the printed lines, computed and not run. The version is what bundle.mjs writes into the
 * bundle's package.json: OMEGA_RELEASE_VERSION from `env`, else packages/cli/package.json's version.
 */
export function packCliPlan({ repoRoot = REPO_ROOT, out, build = true, env = {} }) {
  const cliPkg = JSON.parse(readFileSync(path.join(repoRoot, "packages", "cli", "package.json"), "utf8"));
  const version = env.OMEGA_RELEASE_VERSION || cliPkg.version;
  const bundleDir = path.join(repoRoot, "packages", "cli", "dist-bundle");
  const step = (label, command, display, args, cwd) => ({ label, command, args, cwd, display: [display, ...args].map(quote).join(" ") });
  const steps = [];
  if (build) {
    steps.push(step("install dependencies", "pnpm", "pnpm", ["install", "--frozen-lockfile"], repoRoot));
    steps.push(step("build the workspace", "pnpm", "pnpm", ["-r", "--sort", "build"], repoRoot));
  }
  steps.push(step("bundle the CLI", process.execPath, "node", ["packages/cli/scripts/bundle.mjs"], repoRoot));
  steps.push(step("npm pack the bundle", npmCommand(), "npm", ["pack", "--silent", "--pack-destination", out], bundleDir));
  return finishPlan({ steps, out, bundleDir, log: path.join(out, PACK_CLI_LOG), tarball: path.join(out, tarballFileName(cliPkg.name, version)) });
}

function finishPlan(plan) {
  return {
    ...plan,
    install: `npm install -g ${quote(plan.tarball)}`,
    installPrefix: `npm install -g --prefix <dir> ${quote(plan.tarball)}`
  };
}

/** The last lines: the log, the tarball and, last, the install line as it is copied. */
function printResult(plan, write) {
  write(`pack-cli: the steps' output is in ${quote(plan.log)}`);
  write(`CLI tarball: ${plan.tarball}`);
  write(plan.install);
}

/** The step's line: its number, its folder and its command. */
function stepLine(step, index, count) {
  return `pack-cli: step ${index + 1}/${count} (${path.relative(REPO_ROOT, step.cwd) || "."}) ${step.display}`;
}

/** Run one step with its stdout and stderr appended to the log file `logFd`; `capture` also keeps its stdout. Resolves the exit code. */
function runStep({ command, args, cwd }, logFd, { capture = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", capture ? "pipe" : logFd, logFd] });
    let stdout = "";
    if (capture) child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); writeSync(logFd, chunk); });
    child.on("error", (error) => resolve({ code: -1, stdout, error: error.message }));
    child.on("close", (code) => resolve({ code, stdout }));
  });
}

/** The last `count` lines of the log file, for a failed step. */
function logTail(file, count) {
  try { return readFileSync(file, "utf8").replace(/\n+$/, "").split("\n").slice(-count); } catch { return []; }
}

export async function main(argv, { env = process.env, cwd = env.INIT_CWD || process.cwd(), write = (line) => console.log(line) } = {}) {
  let options;
  try {
    options = parsePackCliArgs(argv, { cwd });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const plan = packCliPlan({ out: options.out, build: options.build, env });
  if (options.dryRun) {
    write("pack-cli: dry run, these steps are not run and nothing is written");
    plan.steps.forEach((step, index) => write(stepLine(step, index, plan.steps.length)));
    printResult(plan, write);
    return 0;
  }
  await mkdir(options.out, { recursive: true });
  let packed = "";
  // One log per run: the steps' own output, each under a header line naming the step.
  const logFd = openSync(plan.log, "w");
  try {
    for (const [index, step] of plan.steps.entries()) {
      const line = stepLine(step, index, plan.steps.length);
      write(line);
      writeSync(logFd, `${index === 0 ? "" : "\n"}=== ${line}\n`);
      const isPack = index === plan.steps.length - 1;
      const result = await runStep(step, logFd, { capture: isPack });
      if (result.code !== 0) {
        for (const tail of logTail(plan.log, FAILED_TAIL_LINES)) console.error(tail);
        console.error(`pack-cli: step ${index + 1} (${step.label}) failed with exit ${result.code}${result.error ? `: ${result.error}` : ""}; its output is in ${quote(plan.log)}`);
        if (step.command === "pnpm" && result.code === -1) console.error("pack-cli: pnpm is not on PATH; get it with `corepack enable` (see the Installation page)");
        return 1;
      }
      if (isPack) packed = result.stdout.trim().split("\n").at(-1)?.trim() ?? "";
    }
  } finally {
    closeSync(logFd);
  }
  // npm pack --silent prints the file name it wrote; the bundle's package.json gives the version it really has.
  const bundlePkg = JSON.parse(readFileSync(path.join(plan.bundleDir, "package.json"), "utf8"));
  for (const requiredDir of ["node_runtime", "python-bridge"]) {
    if (!Array.isArray(bundlePkg.files) || !bundlePkg.files.includes(requiredDir)) {
      console.error(`pack-cli: bundle package.json is missing ${requiredDir} in files`);
      return 1;
    }
  }
  for (const requiredBridgeFile of [
    "node_runtime/runtime.mjs",
    "node_runtime/adapters/langgraph-js.js",
    "node_runtime/adapters/vercel-ai.js",
    "python-bridge/omega_bridge/bootstrap.py",
    "python-bridge/omega_bridge/_orjson_compat.py",
    "python-bridge/omega_bridge/adapters/langgraph.py"
  ]) {
    if (!existsSync(path.join(plan.bundleDir, requiredBridgeFile))) {
      console.error(`pack-cli: bundle is missing required bridge runtime file: ${requiredBridgeFile}`);
      return 1;
    }
  }
  const expected = tarballFileName(bundlePkg.name, bundlePkg.version);
  const name = packed || expected;
  const tarball = path.join(options.out, name);
  if (!existsSync(tarball)) {
    console.error(`pack-cli: npm pack reported ${name || "no file"}, and ${tarball} does not exist`);
    return 1;
  }
  printResult(finishPlan({ ...plan, tarball }), write);
  return 0;
}

if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
