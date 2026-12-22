#!/usr/bin/env node
// Internal measurement tool: the society scale tiers of bench/society-1000-scale/run-bench.mjs
// (100, 500, 1,000 and 2,000 agents running a map -> review -> reduce workflow on the distributed
// society runtime). Each tier runs runScaleTier in this process: warm-up runs are discarded, then the
// measured rounds run one after another. Counters are the router and task counts of the first
// measured round (deterministic), plus how many later rounds differ from it; publishes per second,
// workflow time and publish latency are noisy info values. Every result is a deterministic fixture,
// not a live provider. Needs packages/core and packages/cli built.
//
// A run-bench.mjs that does not export runScaleTier (it calls main() when imported) is loaded from a
// copy in its own directory with the function exported and the main() call removed; the copy is
// deleted once it is imported. So the same script measures a tree from before that export.
// Run: node bench/lightspeed/society-scale.mjs [--json] [--rounds 25] [--warmups 3]  (the defaults)
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_ROUNDS,
  DEFAULT_WARMUPS,
  TIERS,
  exposeRunScaleTier,
  formatTable,
  parseCliArgs,
  summarizeSociety,
} from "./society-lib.mjs";

const BENCH = fileURLToPath(new URL("../society-1000-scale/run-bench.mjs", import.meta.url));

/** runScaleTier of this tree's run-bench.mjs, and how it was loaded. */
async function loadRunScaleTier() {
  const plan = exposeRunScaleTier(readFileSync(BENCH, "utf8"));
  if (!plan.patched) {
    const module = await import(pathToFileURL(BENCH).href);
    return { runScaleTier: module.runScaleTier, harness: "exported runScaleTier" };
  }
  // Same directory, so the copy resolves packages/core and packages/cli dist as the original does.
  const copy = join(dirname(BENCH), `.society-scale-${process.pid}.mjs`);
  writeFileSync(copy, plan.source);
  try {
    const module = await import(pathToFileURL(copy).href);
    return {
      runScaleTier: module.runScaleTier,
      harness: "patched copy (no export, main() removed)",
    };
  } finally {
    rmSync(copy, { force: true });
  }
}

/** Shared bench/lightspeed contract: `{ name, counters, info, notes }`. */
export async function measure(options = {}) {
  const rounds = options.rounds ?? DEFAULT_ROUNDS;
  const warmups = options.warmups ?? DEFAULT_WARMUPS;
  const { runScaleTier, harness } = await loadRunScaleTier();
  if (typeof runScaleTier !== "function") throw new Error(`${BENCH} has no runScaleTier.`);
  const tiers = [];
  for (const config of TIERS) {
    for (let warmup = 0; warmup < warmups; warmup += 1) await runScaleTier(config, 0);
    const rows = [];
    for (let round = 1; round <= rounds; round += 1) rows.push(await runScaleTier(config, round));
    tiers.push({ label: config.label, rows });
  }
  return summarizeSociety(tiers, { node: process.version, harness, warmups });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseCliArgs(process.argv.slice(2));
  // runScaleTier prints nothing; stdout carries only the result.
  const report = await measure(options);
  if (options.json) process.stdout.write(`${JSON.stringify(report)}\n`);
  else console.log(formatTable(report));
}
