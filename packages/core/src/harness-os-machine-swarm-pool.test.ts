import { describe, expect, it } from "vitest";

import {
  createSwarmPool,
  createSwarmPoolReconciler,
  labelsMatchPool,
  selectPoolForRequirements,
  type SwarmPoolDriver,
} from "./harness-os-machine.js";

function fakeDriver() {
  const started: string[] = [];
  const terminated: string[] = [];
  const driver: SwarmPoolDriver = {
    kind: "fake",
    async provision({ workerId, pool }) {
      started.push(workerId);
      return {
        workerId,
        providerRef: `fake-${workerId}`,
        startedAtMs: started.length,
        labels: { ...pool.labels },
      };
    },
    async terminate(worker) {
      terminated.push(worker.workerId);
    },
  };
  return { driver, started, terminated };
}

describe("swarm worker pools", () => {
  it("scales from min to max and back to min from queued plus leased work", async () => {
    const fake = fakeDriver();
    const pool = createSwarmPool({
      spec: { driver: "docker", min: 1, max: 4, slots: 2, labels: { zone: "test" } },
      driver: fake.driver,
    });

    expect(pool.desiredCount({ queued: 0, leased: 0 })).toBe(1);
    expect((await pool.reconcile({ queued: 0, leased: 0 })).current).toBe(1);
    expect((await pool.reconcile({ queued: 5, leased: 0 })).current).toBe(3);
    expect((await pool.reconcile({ queued: 20, leased: 2 })).current).toBe(4);
    expect((await pool.reconcile({ queued: 0, leased: 0 })).current).toBe(1);
    expect(fake.started).toEqual([
      "swarm-worker-1",
      "swarm-worker-2",
      "swarm-worker-3",
      "swarm-worker-4",
    ]);
    expect(fake.terminated).toHaveLength(3);
    expect(pool.workers()).toHaveLength(1);
  });

  it("does not provision a BYO pool and prints a safe worker command", async () => {
    const pool = createSwarmPool({
      spec: { driver: "byo", min: 0, max: 10, slots: 8, labels: { team: "research" } },
      swarmUrl: "https://hub.example/swarm/v1",
      joinToken: "token-with'quote",
    });

    const report = await pool.reconcile({ queued: 1, leased: 0 });
    expect(report.actions[0]?.outcome).toBe("failed");
    expect(pool.workerCommand()).toBe(
      "omega worker --swarm 'https://hub.example/swarm/v1' --join-token 'token-with'\\''quote' --slots 8 --labels 'team=research'",
    );
  });

  it("serializes pool reconciles and shares one workload snapshot across pools", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeDriver();
    const slow: SwarmPoolDriver = {
      ...fake.driver,
      async provision(request) {
        await gate;
        return fake.driver.provision(request);
      },
    };
    const pool = createSwarmPool({ spec: { driver: "docker", min: 0, max: 2 }, driver: slow });
    const reconciler = createSwarmPoolReconciler({
      pools: [pool],
      workload: { queued: 1, leased: 0 },
    });
    const first = reconciler.reconcile();
    const second = await reconciler.reconcile();
    expect(second.skippedOverlap).toBe(true);
    release?.();
    expect((await first).pools[0]?.current).toBe(1);
  });

  it("matches required labels exactly and picks deterministically", () => {
    expect(labelsMatchPool({ gpu: "a10", region: "us" }, { gpu: "a10" })).toBe(true);
    expect(labelsMatchPool({ gpu: "a10" }, { gpu: "h100" })).toBe(false);
    const decision = selectPoolForRequirements(
      [
        { poolId: "pool-z", labels: { gpu: "a10" } },
        { poolId: "pool-a", labels: { gpu: "a10", region: "us" } },
      ],
      { gpu: "a10" },
    );
    expect(decision.selected?.poolId).toBe("pool-a");
    expect(decision.candidates.every((candidate) => candidate.eligible)).toBe(true);
  });
});
