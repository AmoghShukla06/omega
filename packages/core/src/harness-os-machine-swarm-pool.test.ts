import { afterEach, describe, expect, it } from "vitest";

import { createWorkQueue } from "./harness-os-process-queue.js";
import {
  createSwarmPoolReconciler,
  createSwarmWorkerPool,
  desiredSwarmPoolSize,
  parseSwarmPools,
  placeSwarmDemand,
  resolveSwarmPoolDriver,
  selectPoolForRequirements,
  swarmWorkerCommand,
  type SwarmDemand,
  type SwarmPoolDriver,
} from "./harness-os-machine.js";
import {
  registerRemoteSandboxProvider,
  resetRemoteSandboxProvidersForTests,
} from "./sandbox-remote.js";

function fakeDriver(): {
  readonly driver: SwarmPoolDriver;
  readonly started: string[];
  readonly terminated: string[];
} {
  const started: string[] = [];
  const terminated: string[] = [];
  return {
    started,
    terminated,
    driver: {
      kind: "fake",
      async provision(workerId) {
        started.push(workerId);
        return { workerId, providerRef: `fake-${workerId}`, startedAtMs: started.length };
      },
      async terminate(worker) {
        terminated.push(worker.workerId);
      },
    },
  };
}

const CONTEXT = { swarmUrl: "https://hub.example/", swarmId: "swarm-a" } as const;

afterEach(() => resetRemoteSandboxProvidersForTests());

describe("swarm worker pools", () => {
  it("scales from zero up to max and back down to min as a real queue drains", async () => {
    const queue = createWorkQueue();
    for (let index = 0; index < 20; index += 1) {
      queue.enqueue({ idempotencyKey: `item-${index}`, kind: "member", payload: { index } });
    }
    const demand = (): readonly SwarmDemand[] => [
      {
        requires: {},
        queued: queue.list({ state: "queued" }).length,
        leased: queue.list({ state: "leased" }).length,
      },
    ];
    const [spec] = parseSwarmPools({
      pools: [{ id: "fleet", driver: "docker", min: 2, max: 5, slots: 2 }],
    });
    const fake = fakeDriver();
    const pool = createSwarmWorkerPool({ pool: spec!, driver: fake.driver });
    const reconciler = createSwarmPoolReconciler({ pools: [pool], demand });
    const sizes: number[] = [pool.workers().length];

    const step = async (): Promise<void> => {
      sizes.push((await reconciler.reconcile()).pools[0]!.current);
    };
    await step(); // 20 queued: ceil(20 / 2) = 10, clamped to max 5.
    while (queue.list({ state: "queued" }).length > 0) {
      // Every worker slot leases one item and finishes the one it leased last pass.
      for (const leased of queue.list({ state: "leased" })) queue.complete(leased.leaseId!);
      for (let slot = 0; slot < pool.workers().length * spec!.slots; slot += 1)
        queue.lease("worker");
      await step();
    }
    for (const leased of queue.list({ state: "leased" })) queue.complete(leased.leaseId!);
    await step();

    expect(sizes[0]).toBe(0);
    expect(sizes[1]).toBe(5);
    expect(Math.max(...sizes)).toBe(5);
    expect(sizes.at(-1)).toBe(2);
    expect(queue.list({ state: "done" })).toHaveLength(20);
    expect(fake.started).toEqual(["fleet-w1", "fleet-w2", "fleet-w3", "fleet-w4", "fleet-w5"]);
    // Scale-down removes the newest workers first.
    expect(fake.terminated).toEqual(["fleet-w5", "fleet-w4", "fleet-w3"]);
    expect(pool.workers().map((worker) => worker.workerId)).toEqual(["fleet-w1", "fleet-w2"]);
  });

  it("computes clamp(ceil((queued + leased) / slots), min, max)", () => {
    const [pool] = parseSwarmPools({ pools: [{ driver: "byo", min: 1, max: 4, slots: 3 }] });
    expect(desiredSwarmPoolSize(pool!, { queued: 0, leased: 0 })).toBe(1);
    expect(desiredSwarmPoolSize(pool!, { queued: 4, leased: 3 })).toBe(3);
    expect(desiredSwarmPoolSize(pool!, { queued: 400, leased: 0 })).toBe(4);
  });

  it("places demand on one pool by requires labels, so pools never double-scale", async () => {
    const pools = parseSwarmPools({
      pools: [
        { id: "cpu", driver: "docker", min: 0, max: 10 },
        {
          id: "gpu",
          driver: "command:/opt/provision-gpu",
          min: 0,
          max: 10,
          labels: { gpu: "a10" },
        },
      ],
    });
    const placed = placeSwarmDemand(pools, [
      { requires: {}, queued: 3, leased: 1 },
      { requires: { gpu: "a10" }, queued: 2, leased: 0 },
      { requires: { pool: "gpu" }, queued: 1, leased: 0 },
      { requires: { gpu: "h100" }, queued: 7, leased: 0 },
    ]);
    expect(placed.workloads.get("cpu")).toEqual({ queued: 3, leased: 1 });
    expect(placed.workloads.get("gpu")).toEqual({ queued: 3, leased: 0 });
    expect(placed.unplaced).toEqual({ queued: 7, leased: 0 });

    const cpu = fakeDriver();
    const gpu = fakeDriver();
    const reconciler = createSwarmPoolReconciler({
      pools: [
        createSwarmWorkerPool({ pool: pools[0]!, driver: cpu.driver }),
        createSwarmWorkerPool({ pool: pools[1]!, driver: gpu.driver }),
      ],
      demand: () => [
        { requires: {}, queued: 3, leased: 0 },
        { requires: { gpu: "a10" }, queued: 2, leased: 0 },
      ],
    });
    const report = await reconciler.reconcile();
    expect(report.pools.map((pool) => [pool.poolId, pool.current])).toEqual([
      ["cpu", 3],
      ["gpu", 2],
    ]);
  });

  it("matches required labels exactly and prefers pools in the order given", () => {
    const decision = selectPoolForRequirements(
      [
        { poolId: "pool-z", labels: { gpu: "a10" } },
        { poolId: "pool-a", labels: { gpu: "a10", region: "us" } },
        { poolId: "pool-b", labels: {} },
      ],
      { gpu: "a10" },
    );
    expect(decision.selected?.poolId).toBe("pool-z");
    expect(
      selectPoolForRequirements(
        [
          { poolId: "pool-a", labels: { region: "us" } },
          { poolId: "pool-z", labels: {} },
        ],
        {},
      ).selected?.poolId,
    ).toBe("pool-a");
    expect(
      decision.candidates.find((candidate) => candidate.pool.poolId === "pool-b")?.reasons,
    ).toEqual(["requires gpu=a10"]);
  });

  it("serializes reconciles and drops an overlapping tick", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeDriver();
    const slow: SwarmPoolDriver = {
      ...fake.driver,
      async provision(workerId, pool) {
        await gate;
        return fake.driver.provision(workerId, pool);
      },
    };
    const [spec] = parseSwarmPools({ pools: [{ driver: "docker", min: 0, max: 2 }] });
    const reconciler = createSwarmPoolReconciler({
      pools: [createSwarmWorkerPool({ pool: spec!, driver: slow })],
      demand: () => [{ requires: {}, queued: 1, leased: 0 }],
    });
    const first = reconciler.reconcile();
    expect((await reconciler.reconcile()).skippedOverlap).toBe(true);
    release();
    expect((await first).pools[0]?.current).toBe(1);
    expect(fake.started).toEqual(["docker-1-w1"]);
  });

  it("retries a failed provision on the next pass and shuts down every worker it started", async () => {
    const fake = fakeDriver();
    let failures = 1;
    const flaky: SwarmPoolDriver = {
      ...fake.driver,
      async provision(workerId, pool) {
        if (failures-- > 0) throw new Error("backend busy");
        return fake.driver.provision(workerId, pool);
      },
    };
    const [spec] = parseSwarmPools({ pools: [{ id: "flaky", driver: "docker", min: 0, max: 3 }] });
    const pool = createSwarmWorkerPool({ pool: spec!, driver: flaky });
    const first = await pool.reconcile({ queued: 2, leased: 0 });
    expect(first.actions).toEqual([
      { workerId: "flaky-w1", action: "provision", outcome: "failed", detail: "backend busy" },
    ]);
    expect((await pool.reconcile({ queued: 2, leased: 0 })).current).toBe(2);
    const shutdown = await pool.shutdown();
    expect(shutdown.current).toBe(0);
    expect(fake.terminated).toEqual(["flaky-w3", "flaky-w2"]);
  });

  it("starts nothing for a byo pool and prints a worker command with the token as an env reference", async () => {
    const [spec] = parseSwarmPools({
      pools: [
        { id: "laptops", driver: "byo", min: 0, max: 10, slots: 8, labels: { team: "it's" } },
      ],
    });
    expect(resolveSwarmPoolDriver(spec!, CONTEXT)).toBeUndefined();
    const report = await createSwarmWorkerPool({ pool: spec! }).reconcile({ queued: 9, leased: 0 });
    expect(report).toMatchObject({ desired: 2, current: 0, actions: [] });
    expect(swarmWorkerCommand({ ...CONTEXT, slots: spec!.slots, labels: spec!.labels })).toBe(
      `omega worker --swarm 'https://hub.example/' --swarm-id 'swarm-a' --join-token "$OMEGA_SWARM_TOKEN" --watch --slots 8` +
        ` --labels 'pool=laptops' --labels 'team=it'\\''s'`,
    );
  });

  it("runs docker workers with the token passed by env name, never in argv", async () => {
    const calls: { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv }[] = [];
    const previous = process.env.OMEGA_SWARM_TOKEN;
    process.env.OMEGA_SWARM_TOKEN = "secret-swarm-token";
    try {
      const [spec] = parseSwarmPools({
        pools: [{ id: "local", driver: "docker", min: 0, max: 1, template: "omega-worker:1" }],
      });
      const driver = resolveSwarmPoolDriver(spec!, {
        swarmUrl: "http://127.0.0.1:8787",
        swarmId: "swarm-a",
        docker: async (args, env) => {
          calls.push({ args, env });
          return args[0] === "run" ? "0123456789abcdef\n" : "";
        },
      })!;
      const worker = await driver.provision("local-w1", spec!);
      await driver.terminate(worker);
      expect(worker.providerRef).toBe("0123456789abcdef");
      const run = calls[0]!.args;
      expect(run).toContain("--network");
      expect(run.slice(run.indexOf("--env"), run.indexOf("--env") + 2)).toEqual([
        "--env",
        "OMEGA_SWARM_TOKEN",
      ]);
      expect(run.at(-1)).toContain(`--join-token "$OMEGA_SWARM_TOKEN"`);
      expect(run.at(-1)).toContain(`--worker-id 'local-w1'`);
      expect(JSON.stringify(calls.map((call) => call.args))).not.toContain("secret-swarm-token");
      expect(calls[0]!.env.OMEGA_SWARM_TOKEN).toBe("secret-swarm-token");
      expect(calls[1]!.args).toEqual(["rm", "--force", "0123456789abcdef"]);
    } finally {
      if (previous === undefined) delete process.env.OMEGA_SWARM_TOKEN;
      else process.env.OMEGA_SWARM_TOKEN = previous;
    }
  });

  it("resolves hosted drivers through the remote sandbox registry and refuses to launch them", () => {
    resetRemoteSandboxProvidersForTests();
    const pools = parseSwarmPools({
      pools: [
        { driver: "modal", min: 0, max: 5 },
        { driver: "omega", min: 0, max: 5 },
        { driver: "e2b", min: 0, max: 5 },
      ],
    });
    expect(() => resolveSwarmPoolDriver(pools[0]!, CONTEXT)).toThrow(/modal is not registered/u);
    registerRemoteSandboxProvider("modal", () => {
      throw new Error("never created");
    });
    expect(() => resolveSwarmPoolDriver(pools[0]!, CONTEXT)).toThrow(/single-use tokens/u);
    expect(() => resolveSwarmPoolDriver(pools[1]!, CONTEXT)).toThrow(/omega is not registered/u);
    // A fake driver stands in for a hosted backend in tests and embedders.
    expect(
      resolveSwarmPoolDriver(pools[2]!, { ...CONTEXT, drivers: { e2b: fakeDriver().driver } })
        ?.kind,
    ).toBe("fake");
  });

  it("refuses malformed pool specs", () => {
    expect(() => parseSwarmPools({})).toThrow(/pools array/u);
    expect(() => parseSwarmPools({ pools: [{ driver: "k8s", min: 0, max: 1 }] })).toThrow(
      /Unknown swarm pool driver/u,
    );
    expect(() => parseSwarmPools({ pools: [{ driver: "command:  ", min: 0, max: 1 }] })).toThrow(
      /Unknown swarm pool driver/u,
    );
    expect(() => parseSwarmPools({ pools: [{ driver: "byo", min: 3, max: 1 }] })).toThrow(
      /max below min/u,
    );
    expect(() => parseSwarmPools({ pools: [{ driver: "byo", min: 0, max: 1, slots: 0 }] })).toThrow(
      /slots/u,
    );
    expect(() =>
      parseSwarmPools({
        pools: [
          { id: "a", driver: "byo", min: 0, max: 1 },
          { id: "a", driver: "docker", min: 0, max: 1 },
        ],
      }),
    ).toThrow(/Duplicate swarm pool id a/u);
  });
});
