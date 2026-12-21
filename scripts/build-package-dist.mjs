#!/usr/bin/env node

/**
 * BUILD A PACKAGE WITHOUT TAKING ITS `dist` AWAY (OMEGA-QA-022 / QA-0147).
 *
 * Replaces `clean-package-dist && tsc -p tsconfig.json`, which deletes `dist` and then spends
 * seconds compiling into the hole it just made. Anything importing that package during the window
 * crashes with `ERR_MODULE_NOT_FOUND` — and `packages/cli`'s `test` script opens with
 * `pnpm --filter @omega/core build`, so the window is hit on every suite run.
 *
 *     node ../../scripts/build-package-dist.mjs tsc -p tsconfig.json
 *
 * The compiler is run with `--outDir <staging>` appended (a CLI flag beats the same key in the
 * loaded project), and the staged tree is then published file by file — see `lib/dist-publish.mjs`
 * for why file renames rather than a directory swap.
 *
 * Two consequences worth naming:
 *  - A FAILED compile no longer destroys the previous `dist`. Nothing is published unless the
 *    compiler exits 0. That is a deliberate change: a broken build used to leave the package with no
 *    output at all, which is how one failure became every dependent's failure.
 *  - Staging lives inside the package root, so every rename stays on one filesystem.
 *
 * Leftovers from a killed build (`.dist-staging-*`) are swept on the next run, so `kill -9` during a
 * build costs disk until the next build and nothing else.
 */

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { publishStagedDist, withFilesystemRetry } from "./lib/dist-publish.mjs";
import { preparePackageBins } from './lib/package-bins.mjs';
import { linkPublishedWorkspaceAliases } from "./link-published-workspace-aliases.mjs";

/** Staging directories are named so they are recognisable, greppable and sweepable. */
const STAGING_PREFIX = ".dist-staging-";

const packageRoot = path.resolve(process.cwd());
const command = process.argv.slice(2);

if (command.length === 0) {
  process.stderr.write("Usage: build-package-dist.mjs <compiler> [args...]\n");
  process.exit(1);
}

let manifest;
try {
  manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Cannot build a package without a valid package.json: ${detail}\n`);
  process.exit(1);
}

if (
  manifest === null ||
  typeof manifest !== "object" ||
  Array.isArray(manifest) ||
  typeof manifest.name !== "string" ||
  manifest.name.trim() === ""
) {
  process.stderr.write("Cannot build a package without a named package.json.\n");
  process.exit(1);
}

const distDir = path.join(packageRoot, "dist");
// The same fail-closed guard the clean script uses: only ever touch `<pkg>/dist`.
if (packageRoot === path.parse(packageRoot).root || path.dirname(distDir) !== packageRoot) {
  process.stderr.write(`Refusing to build into an unexpected dist path: ${distDir}\n`);
  process.exit(1);
}

/** True when a process id still exists — signal 0 tests for the process without touching it. */
function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists and belongs to someone else, which still counts as alive.
    return error !== null && typeof error === "object" && error.code === "EPERM";
  }
}

/**
 * Drop staging trees a previous run left behind (killed compiler, kill -9, full disk) — but ONLY
 * those whose owning process is gone. The pid is in the directory name for exactly this reason: two
 * builds of the same package at once must not delete each other's work mid-compile.
 */
function sweepAbandonedStaging() {
  for (const entry of readdirSync(packageRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(STAGING_PREFIX)) continue;
    const owner = Number.parseInt(entry.name.slice(STAGING_PREFIX.length), 10);
    if (Number.isInteger(owner) && owner !== process.pid && processIsAlive(owner)) continue;
    try {
      rmSync(path.join(packageRoot, entry.name), { recursive: true, force: true });
    } catch {
      // Someone else got there first. Leaving it costs disk, never correctness.
    }
  }
}

sweepAbandonedStaging();

const stagingDir = path.join(packageRoot, `${STAGING_PREFIX}${process.pid}`);
withFilesystemRetry(
  () => rmSync(stagingDir, { recursive: true, force: true }),
  `clearing staging ${stagingDir}`
);
mkdirSync(stagingDir, { recursive: true });

const [binary, ...args] = command;
let compiler = binary;
let compilerArgs = [...args, "--outDir", stagingDir];
let shell = process.platform === "win32";
if (binary === "tsc") {
  const packageRequire = createRequire(path.join(packageRoot, "package.json"));
  compiler = process.execPath;
  compilerArgs = [packageRequire.resolve("typescript/bin/tsc"), ...compilerArgs];
  shell = false;
} else if (binary === "node" || path.resolve(binary) === process.execPath) {
  compiler = process.execPath;
  shell = false;
}
const compiled = spawnSync(compiler, compilerArgs, {
  cwd: packageRoot,
  stdio: "inherit",
  shell
});

if (compiled.error !== undefined || compiled.status !== 0) {
  rmSync(stagingDir, { recursive: true, force: true });
  const detail = compiled.error instanceof Error ? `: ${compiled.error.message}` : "";
  process.stderr.write(
    `${manifest.name}: build failed${detail} — dist left as it was, nothing was published.\n`
  );
  process.exit(compiled.status === null || compiled.status === 0 ? 1 : compiled.status);
}

if (!existsSync(stagingDir)) {
  process.stderr.write(`${manifest.name}: the compiler produced no output directory.\n`);
  process.exit(1);
}

try {
  await preparePackageBins({ packageRoot, manifest, distDir: stagingDir });
  publishStagedDist({ stagingDir, distDir });
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${manifest.name}: could not publish the build: ${detail}\n`);
  process.exit(1);
}

try {
  linkPublishedWorkspaceAliases(path.resolve(packageRoot, "../.."), { onlyPackageDir: packageRoot });
} catch {
  // Non-workspace standalone builds skip root alias linking.
}
