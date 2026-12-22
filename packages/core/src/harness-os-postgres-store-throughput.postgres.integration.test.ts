// Throughput of the harness's Postgres stores on their DEFAULT client, against a REAL server: the work
// queue, tenant leases, the society store and the process-kernel snapshot store. Each store runs 400
// operations over 100 items, one at a time, and must reach 300 operations a second with no single
// operation holding the event loop for more than 10 ms (every call is synchronous, so the time a call
// takes is the time the loop is held). Society and kernel cost grows with how much they hold, so the
// figures are for 100 members or processes.
//
// Runs only when OMEGA_TEST_POSTGRES_URL names a server. The default client must be the one under test,
// so OMEGA_POSTGRES_BRIDGE must not be set to psql. Each run uses its own schema and drops it.
//
// Every write waits for its commit to reach the server's data directory, so the server's disk sets much
// of the rate. On a 16 vCPU host the process kernel clears 300 a second with the data directory in memory
// (tmpfs) and stays under it on a persistent disk; run it on its own, since other work on the host lowers
// every figure.

import { execFileSync } from "node:child_process";

import { afterAll, describe, expect, it } from "vitest";

import { createSocietyScheduler } from "./harness-os/society/index.js";
import {
  createWorkQueue,
  createWorkQueuePostgresEventStore,
} from "./harness-os/process-queue/index.js";
import { createTenantLeasePostgresStore } from "./harness-os/tenant-lease/index.js";
import {
  createAgentProcessKernelPostgresSnapshotStore,
  loadProcessKernel,
} from "./harness-os/runtime/durable-process-kernel.js";
import {
  createDurableSociety,
  loadDurableSociety,
} from "./harness-os/runtime/society-persistence.js";
import { createSocietyPostgresStore } from "./harness-os/runtime/society-postgres-store.js";

const CONNECTION = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const PSQL = process.env.OMEGA_TEST_PSQL?.trim() || "psql";
const SCHEMA = `omega_tp_it_${process.pid}_${Date.now().toString(36)}`;
const ITEMS = 100;
const MIN_OPS_PER_SEC = 300;
const MAX_OP_MS = 10;
/** Best of three: one GC pause or noisy neighbour on a shared runner should not decide the result. */
const ATTEMPTS = 3;

interface Measure {
  readonly ops: number;
  readonly opsPerSec: number;
  readonly p95Ms: number;
  readonly maxOpMs: number;
}

function psql(sql: string): string {
  return execFileSync(
    PSQL,
    [
      "--no-psqlrc",
      "--set",
      "ON_ERROR_STOP=1",
      "--tuples-only",
      "--no-align",
      "--dbname",
      CONNECTION,
      "--command",
      sql,
    ],
    {
      encoding: "utf8",
    },
  );
}

/** Run each op synchronously and time it; yield to the loop every 20 ops as a real caller would. */
async function measure(ops: readonly (() => unknown)[]): Promise<Measure> {
  const times: number[] = [];
  const started = performance.now();
  for (const [index, op] of ops.entries()) {
    const t = performance.now();
    op();
    times.push(performance.now() - t);
    if (index % 20 === 19) await new Promise((resolve) => setImmediate(resolve));
  }
  const wallSec = (performance.now() - started) / 1000;
  const sorted = [...times].sort((a, b) => a - b);
  return {
    ops: times.length,
    opsPerSec: Math.round(times.length / wallSec),
    p95Ms: Math.round((sorted[Math.floor(sorted.length * 0.95)] ?? 0) * 100) / 100,
    maxOpMs: Math.round((sorted[sorted.length - 1] ?? 0) * 100) / 100,
  };
}

async function bestOf(
  name: string,
  build: (run: number) => readonly (() => unknown)[],
): Promise<Measure> {
  let best: Measure | undefined;
  for (let run = 0; run < ATTEMPTS; run += 1) {
    const result = await measure(build(run));
    if (best === undefined || result.maxOpMs < best.maxOpMs) best = result;
    if (result.opsPerSec >= MIN_OPS_PER_SEC && result.maxOpMs <= MAX_OP_MS) {
      best = result;
      break;
    }
  }
  console.log(`[postgres store throughput] ${name}: ${JSON.stringify(best)}`);
  return best!;
}

function meetsBar(result: Measure): void {
  expect(result.ops).toBe(ITEMS * 4);
  expect(result.opsPerSec).toBeGreaterThanOrEqual(MIN_OPS_PER_SEC);
  expect(result.maxOpMs).toBeLessThanOrEqual(MAX_OP_MS);
}

describe.skipIf(CONNECTION.length === 0)(
  "Postgres stores on the default client: throughput and event-loop hold",
  { timeout: 120_000 },
  () => {
    afterAll(() => {
      psql(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    });

    it("is not measuring the psql fallback", () => {
      expect(process.env["OMEGA_POSTGRES_BRIDGE"]).not.toBe("psql");
    });

    it("work queue: enqueue, then lease, renew and complete each item", async () => {
      const result = await bestOf("work queue", (run) => {
        const queue = createWorkQueue({
          eventStore: createWorkQueuePostgresEventStore({
            connectionString: CONNECTION,
            schema: SCHEMA,
            table: `wq_${run}`,
          }),
        });
        const leases: string[] = [];
        const ops: (() => unknown)[] = [];
        for (let i = 0; i < ITEMS; i += 1)
          ops.push(() =>
            queue.enqueue({ idempotencyKey: `k-${i}`, kind: "subtask", payload: { i } }),
          );
        for (let i = 0; i < ITEMS; i += 1) {
          ops.push(() => {
            leases[i] = queue.lease(`worker-${i % 8}`)!.leaseId;
          });
          ops.push(() => queue.renewLease(leases[i]!));
          ops.push(() => queue.complete(leases[i]!));
        }
        return ops;
      });
      meetsBar(result);
    });

    it("tenant leases: acquire, renew, fenced write and release each tenant", async () => {
      const result = await bestOf("tenant lease", (run) => {
        const store = createTenantLeasePostgresStore({
          connectionString: CONNECTION,
          schema: SCHEMA,
          tablePrefix: `tl_${run}`,
        });
        const tokens: number[] = [];
        const now = Date.now();
        const ops: (() => unknown)[] = [];
        for (let i = 0; i < ITEMS; i += 1) {
          const tenantId = `t-${i}`;
          ops.push(() => {
            tokens[i] = store.acquire({
              tenantId,
              ownerId: "o1",
              nowMs: now,
              ttlMs: 30_000,
            })!.token;
          });
          ops.push(() =>
            store.renew({
              tenantId,
              ownerId: "o1",
              token: tokens[i]!,
              nowMs: now + 1,
              ttlMs: 30_000,
            }),
          );
          ops.push(() =>
            store.appendFenced({
              tenantId,
              ownerId: "o1",
              token: tokens[i]!,
              nowMs: now + 2,
              payload: { i },
            }),
          );
          ops.push(() => store.release({ tenantId, ownerId: "o1", token: tokens[i]! }));
        }
        return ops;
      });
      meetsBar(result);
    });

    it("society store: spawn, admit, assign and accept for each member, and reload with the whole ledger", async () => {
      let reopen: (() => void) | undefined;
      const result = await bestOf("society", (run) => {
        const societyId = `soc-${run}`;
        const options = {
          connectionString: CONNECTION,
          schema: SCHEMA,
          eventsTable: `se_${run}`,
          snapshotsTable: `ss_${run}`,
        };
        const society = createDurableSociety(
          createSocietyScheduler({ societyId }),
          createSocietyPostgresStore(options),
        );
        reopen = () => {
          const restored = loadDurableSociety({
            societyId,
            store: createSocietyPostgresStore(options),
          });
          expect(restored.getLedger()).toEqual(society.getLedger());
          expect(restored.snapshot().members).toHaveLength(ITEMS);
        };
        const ops: (() => unknown)[] = [];
        for (let i = 0; i < ITEMS; i += 1) {
          ops.push(() =>
            society.spawn({ process: { id: `m-${i}`, kind: "worker", societyId }, capacity: 1 }),
          );
          ops.push(() => society.admit(`m-${i}`));
          ops.push(() =>
            society.assign({ id: `w-${i}`, description: `task ${i}` }, { memberId: `m-${i}` }),
          );
          ops.push(() => society.acceptAssignment(`w-${i}`));
        }
        return ops;
      });
      meetsBar(result);
      reopen?.();
    });

    it("process kernel: spawn, start, heartbeat and stop each process, and reload the same snapshot", async () => {
      let reopen: (() => void) | undefined;
      const result = await bestOf("process kernel", (run) => {
        const options = {
          connectionString: CONNECTION,
          schema: SCHEMA,
          snapshotsTable: `pks_${run}`,
          processesTable: `pkp_${run}`,
          eventsTable: `pke_${run}`,
        };
        const kernel = loadProcessKernel({
          snapshotStore: createAgentProcessKernelPostgresSnapshotStore(options),
        });
        reopen = () => {
          const reloaded = createAgentProcessKernelPostgresSnapshotStore(options).loadSnapshot();
          expect(reloaded?.processes).toEqual(kernel.snapshotKernel().processes);
        };
        const ops: (() => unknown)[] = [];
        for (let i = 0; i < ITEMS; i += 1) {
          ops.push(() =>
            kernel.spawn({ id: `p-${i}`, kind: "worker", identity: { role: "worker" } }),
          );
          ops.push(() => kernel.start(`p-${i}`));
          ops.push(() => kernel.heartbeat(`p-${i}`));
          ops.push(() => kernel.stop(`p-${i}`));
        }
        return ops;
      });
      meetsBar(result);
      reopen?.();
    });
  },
);
