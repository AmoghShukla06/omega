// Delivery accounting for the society scale bench.
// Build first (pnpm --filter '@omega/cli...' build), then run:
//   node --expose-gc --test "bench/society-1000-scale/*.test.mjs"
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const coreDist = fileURLToPath(
  new URL("../../packages/core/dist/harness-os-society-scheduler.js", import.meta.url),
);
const cliDist = fileURLToPath(
  new URL("../../packages/cli/dist/society/fold-tree.js", import.meta.url),
);
const skip =
  existsSync(coreDist) && existsSync(cliDist)
    ? false
    : "packages/core and packages/cli dist are not built";

async function runTier(config) {
  const { runScaleTier } = await import("./run-bench.mjs");
  return runScaleTier(config, 1);
}

function assertAccounting(row) {
  // Each publish names one target, so fan-out is at most 1 and every publish is delivered,
  // rejected or unrouted.
  assert.equal(row.tasksCompleted, row.tasksTotal);
  assert.equal(row.messagesPublished, row.tasksTotal);
  assert.equal(
    row.messagesDelivered + row.invariants.rejectedMessages + row.messagesUnrouted,
    row.messagesPublished,
  );
  assert.equal(
    row.deliveredPct,
    Number(((row.messagesDelivered / row.messagesPublished) * 100).toFixed(2)),
  );
}

test("multi-squad tier reports most publishes as unrouted, not delivered", { skip }, async () => {
  const row = await runTier({
    label: "t-multi",
    teams: 2,
    squadsPerTeam: 2,
    agentsPerSquad: 5,
    tasksPerStage: 40,
  });
  assertAccounting(row);
  assert.ok(
    row.messagesUnrouted > row.messagesDelivered,
    `unrouted ${row.messagesUnrouted} delivered ${row.messagesDelivered}`,
  );
  assert.ok(row.deliveredPct < 50, `deliveredPct ${row.deliveredPct}`);
  // Publish throughput stays in its v1 field; delivery counts are not invariants.
  // workflowMs is rounded in the row, so compare the rate within 1%.
  const pubPerSec = (row.messagesPublished / row.workflowMs) * 1000;
  assert.ok(
    Math.abs(row.messagesPerSec - pubPerSec) <= pubPerSec * 0.01,
    `messagesPerSec ${row.messagesPerSec} vs ${pubPerSec}`,
  );
  assert.equal(row.invariants.droppedMessages, 0);
  assert.equal("unroutedMessages" in row.invariants, false);
  assert.equal("messagesUnrouted" in row.invariants, false);
});

test("single-squad tier delivers every publish except self-targets", { skip }, async () => {
  const row = await runTier({
    label: "t-single",
    teams: 1,
    squadsPerTeam: 1,
    agentsPerSquad: 10,
    tasksPerStage: 40,
  });
  assertAccounting(row);
  assert.ok(
    row.messagesDelivered > row.messagesUnrouted,
    `unrouted ${row.messagesUnrouted} delivered ${row.messagesDelivered}`,
  );
  assert.ok(row.deliveredPct > 50, `deliveredPct ${row.deliveredPct}`);
});

test("delivered and unrouted counts repeat across trials", { skip }, async () => {
  const config = {
    label: "t-repeat",
    teams: 2,
    squadsPerTeam: 2,
    agentsPerSquad: 5,
    tasksPerStage: 40,
  };
  const first = await runTier(config);
  const second = await runTier(config);
  assert.equal(second.messagesDelivered, first.messagesDelivered);
  assert.equal(second.messagesUnrouted, first.messagesUnrouted);
});
