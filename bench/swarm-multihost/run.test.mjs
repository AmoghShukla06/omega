import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateGates,
  lognormalDuration,
  missingLiveFlags,
  percentile,
  P2_GATES,
  syntheticItems,
} from "./run-bench.mjs";

test("lognormal durations stay inside the P2 work envelope", () => {
  let state = 11;
  const next = () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
  const values = Array.from({ length: 10_000 }, () => lognormalDuration(next));
  assert.ok(Math.min(...values) >= 5_000);
  assert.ok(Math.max(...values) <= 120_000);
  assert.ok(percentile(values, 50) > 5_000);
  assert.ok(percentile(values, 50) < 120_000);
});

test("the synthetic item plan is deterministic and carries idempotency effects", () => {
  const first = syntheticItems({ count: 400, seed: 7 });
  const second = syntheticItems({ count: 400, seed: 7 });
  assert.deepEqual(first, second);
  assert.equal(new Set(first.map((item) => item.payload.effectKey)).size, first.length);
  assert.ok(
    first.every((item) => item.payload.durationMs >= 5_000 && item.payload.durationMs <= 120_000),
  );
  const failures = first.filter((item) => item.payload.syntheticFailure).length;
  assert.ok(failures > 0 && failures < first.length);
});

test("P2 gate evaluation names every threshold and passes a complete report", () => {
  const report = {
    workerCount: 20,
    lostItems: 0,
    duplicateDoneEffects: 0,
    missingDoneEffects: 0,
    leaseP99Ms: P2_GATES.leaseP99Ms - 1,
    boardLagP99Ms: P2_GATES.boardLagP99Ms - 1,
    failoverMs: P2_GATES.failoverMs - 1,
    workersReattached: 20,
    subscriberMaxEventsPerSecond: P2_GATES.subscriberEventsPerSecond,
    hubRss: {
      samples: [
        { progress: 0.2, rssBytes: 100 },
        { progress: 0.5, rssBytes: 118 },
        { progress: 1, rssBytes: 80 },
      ],
    },
  };
  const verdict = evaluateGates(report);
  assert.equal(verdict.passed, true);
  assert.equal(verdict.rssFraction, 0.2);
  assert.deepEqual(Object.keys(verdict.checks), [
    "noLostItems",
    "noDuplicateDoneEffects",
    "noMissingDoneEffects",
    "leaseP99",
    "boardLagP99",
    "hubRss",
    "failover",
    "everyWorkerReattached",
    "subscriberRate",
  ]);
});

test("a missing measurement fails closed rather than becoming a pass", () => {
  const verdict = evaluateGates({
    workerCount: 20,
    lostItems: 0,
    duplicateDoneEffects: 0,
    missingDoneEffects: 0,
    leaseP99Ms: null,
    boardLagP99Ms: null,
    failoverMs: null,
    workersReattached: 0,
    subscriberMaxEventsPerSecond: null,
    hubRss: { samples: [] },
  });
  assert.equal(verdict.passed, false);
  assert.equal(verdict.checks.leaseP99, false);
  assert.equal(verdict.checks.hubRss, false);
});

test("a live run names the project, owner and login it needs instead of assuming one", () => {
  assert.deepEqual(missingLiveFlags({}), ["--project"]);
  assert.deepEqual(missingLiveFlags({ directSsh: true }), ["--ssh-user"]);
  assert.deepEqual(missingLiveFlags({ provision: true, provisioned: true, project: "p" }), [
    "--owner",
    "--source-instance",
  ]);
  assert.deepEqual(
    missingLiveFlags({
      provision: true,
      provisioned: true,
      project: "p",
      owner: "o",
      sourceInstance: "s",
    }),
    [],
  );
});
