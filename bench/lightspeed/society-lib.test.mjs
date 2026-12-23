// Tests for the pure society scale helpers. Run: node --test "bench/lightspeed/*.test.mjs" (no build needed).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkMeasurement, resultProblems } from "./run-all.mjs";
import {
  BASE_NOTES,
  DEFAULT_ROUNDS,
  DEFAULT_WARMUPS,
  NAME,
  TIERS,
  exposeRunScaleTier,
  formatTable,
  median,
  parseCliArgs,
  summarizeSociety,
} from "./society-lib.mjs";

const MAIN_CALL = "main().catch((error) => {\n  console.error(error);\n  process.exit(1);\n});\n";

function row(overrides = {}) {
  return {
    messagesPublished: 600,
    messagesDelivered: 23,
    messagesUnrouted: 577,
    messagesPerSec: 10000,
    workflowMs: 60,
    tasksCompleted: 600,
    invariants: { rejectedMessages: 0, droppedMessages: 0 },
    msgLatencyUs: { p50: 12.5 },
    ...overrides,
  };
}

test("parseCliArgs reads --json, --rounds and --warmups", () => {
  assert.deepEqual(parseCliArgs([]), {
    json: false,
    rounds: DEFAULT_ROUNDS,
    warmups: DEFAULT_WARMUPS,
  });
  assert.deepEqual(parseCliArgs(["--json", "--rounds", "3", "--warmups", "0"]), {
    json: true,
    rounds: 3,
    warmups: 0,
  });
  assert.throws(() => parseCliArgs(["--rounds", "0"]), /--rounds needs an integer of at least 1/);
  assert.throws(
    () => parseCliArgs(["--warmups", "-1"]),
    /--warmups needs an integer of at least 0/,
  );
  assert.throws(() => parseCliArgs(["--rounds"]), /--rounds needs/);
  assert.throws(() => parseCliArgs(["--sizes", "1"]), /Unknown argument --sizes/);
});

test("exposeRunScaleTier leaves a file that exports runScaleTier alone", () => {
  const source = "export async function runScaleTier(config) {}\nif (false) main();\n";
  assert.deepEqual(exposeRunScaleTier(source), { patched: false });
});

test("exposeRunScaleTier exports a private runScaleTier and drops the trailing main() call", () => {
  const source = `const a = 1;\nasync function runScaleTier(config, trial) {\n  return a;\n}\n\nasync function main() {}\n\n${MAIN_CALL}`;
  const plan = exposeRunScaleTier(source);
  assert.equal(plan.patched, true);
  assert.match(plan.source, /\nexport async function runScaleTier\(config, trial\) \{/);
  assert.doesNotMatch(plan.source, /main\(\)\.catch/);
  assert.match(plan.source, /async function main\(\) \{\}/);
  assert.equal(plan.source.endsWith("\n"), true);
});

test("exposeRunScaleTier throws on a file of neither shape", () => {
  assert.throws(() => exposeRunScaleTier("const x = 1;\n"), /neither exports runScaleTier/);
  const noMain = "\nasync function runScaleTier() {}\nmain();\n";
  assert.throws(() => exposeRunScaleTier(noMain), /neither exports runScaleTier/);
  const twice = `\nasync function runScaleTier() {}\nasync function runScaleTier() {}\n${MAIN_CALL}`;
  assert.throws(() => exposeRunScaleTier(twice), /neither exports runScaleTier/);
});

test("median handles odd and even lengths", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test("TIERS are the four tiers of run-bench.mjs", () => {
  assert.deepEqual(
    TIERS.map((tier) => tier.label),
    ["100-agents", "500-agents", "1000-agents", "2000-agents-peak"],
  );
  // Read as text, not imported: importing run-bench.mjs needs a build.
  const bench = readFileSync(
    new URL("../society-1000-scale/run-bench.mjs", import.meta.url),
    "utf8",
  );
  for (const { label, teams, squadsPerTeam, agentsPerSquad, tasksPerStage } of TIERS) {
    const line = `{ label: "${label}", teams: ${teams}, squadsPerTeam: ${squadsPerTeam}, agentsPerSquad: ${agentsPerSquad}, tasksPerStage: ${tasksPerStage} }`;
    assert.ok(bench.includes(line), `run-bench.mjs has no tier ${line}`);
  }
});

test("summarizeSociety reports first-round counts, mismatches and spreads", () => {
  const rows = [
    row({ messagesPerSec: 9000, workflowMs: 66.6666 }),
    row({ messagesPerSec: 11000, workflowMs: 54.5454 }),
    row({ messagesPerSec: 10000, workflowMs: 60, messagesDelivered: 24, messagesUnrouted: 576 }),
  ];
  const report = summarizeSociety([{ label: "100-agents", rows }], {
    node: "v22.0.0",
    harness: "exported runScaleTier",
    warmups: 2,
  });
  assert.equal(report.name, NAME);
  assert.deepEqual(report.notes, [...BASE_NOTES]);
  assert.deepEqual(report.counters, {
    tiersMeasured: 1,
    roundsMeasured: 3,
    "100-agents.published": 600,
    "100-agents.delivered": 23,
    "100-agents.unrouted": 577,
    "100-agents.rejected": 0,
    "100-agents.dropped": 0,
    "100-agents.tasksCompleted": 600,
    "100-agents.countMismatches": 1,
  });
  assert.equal(report.info["100-agents.pubPerSec.median"], 10000);
  assert.equal(report.info["100-agents.pubPerSec.min"], 9000);
  assert.equal(report.info["100-agents.pubPerSec.max"], 11000);
  assert.equal(report.info["100-agents.workflowMs.median"], 60);
  assert.equal(report.info["100-agents.msgP50Us.median"], 12.5);
  assert.equal(report.info.harness, "exported runScaleTier");
  assert.deepEqual(checkMeasurement(report), []);
  assert.deepEqual(resultProblems(report), []);
});

test("summarizeSociety leaves out counters a tree does not report", () => {
  const old = row();
  delete old.messagesDelivered;
  delete old.messagesUnrouted;
  delete old.msgLatencyUs;
  const report = summarizeSociety([{ label: "500-agents", rows: [old, { ...old }] }]);
  assert.equal("500-agents.delivered" in report.counters, false);
  assert.equal("500-agents.unrouted" in report.counters, false);
  assert.equal(report.counters["500-agents.countMismatches"], 0);
  assert.equal("500-agents.msgP50Us.median" in report.info, false);
  assert.deepEqual(checkMeasurement(report), []);
});

test("summarizeSociety with no measured tier fails run-all --verify", () => {
  const report = summarizeSociety([{ label: "100-agents", rows: [] }]);
  assert.equal(report.counters.tiersMeasured, 0);
  assert.deepEqual(resultProblems(report), [
    "society-scale: counter tiersMeasured is 0, so it was not measured",
    "society-scale: counter roundsMeasured is 0, so it was not measured",
  ]);
});

test("formatTable prints one line per measured tier", () => {
  const report = summarizeSociety([{ label: "100-agents", rows: [row()] }], {
    node: "v22.0.0",
    harness: "exported runScaleTier",
  });
  assert.equal(
    formatTable(report),
    "society-scale (exported runScaleTier, Node v22.0.0)\n  100-agents: published=600 delivered=23 unrouted=577 pub/s median=10000 [10000..10000]",
  );
});
