#!/usr/bin/env node
// Runs the TypeScript compiler of the package in the working directory with a heap of at least 6 GB:
//   node ../../scripts/typecheck-package.mjs -p tsconfig.json --noEmit
// For a package that needs more than Node's default heap (about 4 GB). A larger heap in the caller's NODE_OPTIONS stays.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { getHeapStatistics } from "node:v8";

const HEAP_MB = 6144;

const tsc = createRequire(path.join(process.cwd(), "package.json")).resolve("typescript/bin/tsc");
// This process has the heap that the compiler would get; an option on the command line would override NODE_OPTIONS.
const enough = getHeapStatistics().heap_size_limit >= HEAP_MB * 2 ** 20;
const heap = enough ? [] : [`--max-old-space-size=${HEAP_MB}`];
const { status, signal, error } = spawnSync(
  process.execPath,
  [...heap, tsc, ...process.argv.slice(2)],
  { stdio: "inherit" },
);
if (status === null)
  console.error(`tsc did not finish: ${error?.message ?? `stopped by ${signal}`}`);
process.exitCode = status ?? 1;
