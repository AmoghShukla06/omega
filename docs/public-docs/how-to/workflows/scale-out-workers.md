# Scale out workers
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/workflows/hw2/scale-out-workers.ts evidence=ci applies-to=sdk,cli -->

Run several worker processes on one SQLite run store, so workers can claim queued agent runs.

## When to use

- **One worker cannot drain the queue** ([steps](#steps)).
- **A worker may die** and its runs must be taken back ([Start a worker per process, one with stale recovery](#start-a-worker-per-process-one-with-stale-recovery)).
- **Each run must run once** however many workers poll ([Share a lease store between the workers](#share-a-lease-store-between-the-workers)).

## When not to use

- **One worker is enough** ([Run background jobs](run-background-jobs.md)).
- **Tenants need fair shares** of the workers ([Share a queue fairly](share-a-queue-fairly.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root. The agents use the keyless `echo` model.
- [Run background jobs](run-background-jobs.md) with one worker first, and read [When a worker dies: stale recovery](../../orchestration/durable-runs.md#when-a-worker-dies-stale-recovery).

## Steps

<!-- steps -->
### Share a lease store between the workers

A lease records which host claimed a run, and when the lease expires. `InMemoryDurableRunLeaseStore` is shared only by workers in one process, so for several processes implement `DurableRunLeaseStore` over storage they all reach: here, SQLite on a shared volume.

Implement `withLease` as an atomic fence check that holds ownership through the action and its renewal or release, under one lock for every write. `BEGIN IMMEDIATE` serializes lease operations across processes, contention is retried for up to five seconds, and WAL mode keeps readers from failing writes. The guarded action must not call another lease mutation.

<!-- include: examples/docs/how-to/workflows/hw2/scale-out-workers.ts#L4-L90 -->
```ts
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DurableRunController,
  DurableRunWorker,
  SqliteDurableRunStore,
  createOmega,
  type DurableRunLease,
  type DurableRunLeaseStore
} from "@omega/core";

// Step 1: a lease store every worker reaches: one row per claimed run.
export class SqliteLeaseStore implements DurableRunLeaseStore {
  private readonly db: DatabaseSync;
  private writing = Promise.resolve();

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 0 });
    this.db.exec("PRAGMA journal_mode = WAL"); // reads never block a lease write, nor it them
    this.db.exec("CREATE TABLE IF NOT EXISTS run_leases (run_id TEXT PRIMARY KEY, lease TEXT)");
  }

  async writeLease(lease: DurableRunLease): Promise<void> {
    await this.transaction(async () => { this.db
      .prepare("INSERT OR REPLACE INTO run_leases (run_id, lease) VALUES (?, ?)")
      .run(lease.runId, JSON.stringify(lease)); });
  }

  async readLease(runId: string): Promise<DurableRunLease | undefined> {
    const row = this.db.prepare("SELECT lease FROM run_leases WHERE run_id = ?").get(runId);
    return row ? (JSON.parse(String(row.lease)) as DurableRunLease) : undefined;
  }

  async releaseLease(runId: string): Promise<void> {
    await this.transaction(async () => { this.db.prepare("DELETE FROM run_leases WHERE run_id = ?").run(runId); });
  }

  async withLease<T>(
    runId: string, fenceToken: string, action: () => Promise<T>,
    update: { expiresAt?: string; release?: boolean } = {}
  ): Promise<T | undefined> {
    return this.transaction(async () => {
      const lease = await this.readLease(runId);
      if (lease?.fenceToken !== fenceToken) return undefined;
      const result = await action();
      if (update.release) this.db.prepare("DELETE FROM run_leases WHERE run_id = ?").run(runId);
      else if (update.expiresAt !== undefined) {
        this.db.prepare("UPDATE run_leases SET lease = ? WHERE run_id = ?")
          .run(JSON.stringify({ ...lease, expiresAt: update.expiresAt }), runId);
      }
      return result;
    });
  }

  private async transaction<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.writing;
    let unlock!: () => void;
    this.writing = new Promise<void>((resolve) => { unlock = resolve; });
    await previous;
    try {
      // Await contention without blocking the event loop: another connection may hold its
      // transaction while awaiting a run-store write. All worker processes use this guard.
      const deadline = Date.now() + 5_000;
      for (;;) {
        try { this.db.exec("BEGIN IMMEDIATE"); break; }
        catch (error) {
          if (!(error instanceof Error) || !error.message.includes("database is locked") || Date.now() >= deadline) throw error;
          await sleep(10);
        }
      }
      try {
        const result = await action();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      unlock();
    }
  }

  close(): void {
    this.db.close();
  }
}
```

### Open the same stores in every worker process

Each worker process opens both stores and a controller over them.

<!-- include: examples/docs/how-to/workflows/hw2/scale-out-workers.ts#L92-L107 -->
```ts
// Step 2: every worker process opens the same run store and lease store.
export async function openController(dir: string) {
  const store = await SqliteDurableRunStore.open(`${dir}/runs.sqlite`); // (1)
  const leaseStore = new SqliteLeaseStore(`${dir}/leases.sqlite`);
  const controller = new DurableRunController({
    runtime: createOmega().runtime, // (2)
    store,
    leaseStore,
    leaseTtlMs: 10 * 60_000 // (3)
  });
  const close = () => {
    store.close();
    leaseStore.close();
  };
  return { controller, close };
}
```

<!-- annotations -->
1. One run store for every worker. Each claim is a SQLite transaction, so two workers cannot claim the same queued run.
2. The runtime must serve every agent in the queue: the keyless `echo` model.
3. How long a claim's lease holds (5 minutes when omitted). The worker renews it every `heartbeatIntervalMs`, a third of this duration by default; choose a duration longer than expected pauses between heartbeats.

### Start a worker per process, one with stale recovery

Each worker's loop calls `claimNext`, runs the run it got, and repeats while the queue has work.

<!-- include: examples/docs/how-to/workflows/hw2/scale-out-workers.ts#L109-L122 -->
```ts
// Step 3: start a worker in each process, and give one of them stale recovery.
export async function startWorker(dir: string, workerId: string, recoverStaleAfterMs?: number) {
  const { controller, close } = await openController(dir);
  const worker = new DurableRunWorker({
    controller,
    workerId, // (1)
    ...(recoverStaleAfterMs !== undefined ? { recoverStaleAfterMs } : {}) // (2)
  });
  try {
    return await worker.run();
  } finally {
    close();
  }
}
```

<!-- annotations -->
1. Recorded on every run this worker claims, as `assignedWorkerId`.
2. Recovers a `running` run whose latest valid `updatedAt` or `startedAt` is at least `recoverStaleAfterMs` ms old. Built-in memory, file and SQLite stores use compare-and-set: atomic `recoverStale` compares the observed `startedAt` before requeuing. Use one recoverer for custom stores without atomic `recoverStale`, whose checkpoint/update writes are separate.
<!-- /steps -->

A recovering worker skips a stale run while its lease is unexpired, whichever host holds it, and takes it back once the lease expires.

To keep a worker polling for new runs, add `idleTimeoutMs: Number.POSITIVE_INFINITY`, as in [Run background jobs](run-background-jobs.md#drain-the-queue-with-a-worker).

<details><summary>Source</summary>

The lease store interface and the in-memory one: `packages/core/src/runs-lease-fencing.ts:10-88`. `leaseStore` and `leaseTtlMs`: `packages/core/src/runs.ts:321-334`, `packages/core/src/runs.ts:770-778`. A claim writes the lease: `packages/core/src/runs.ts:1201-1216`. `claimNext` and stale recovery with the lease check: `packages/core/src/runs.ts:1239-1259`, `packages/core/src/runs.ts:1323-1389`. Leases released when a run ends: `packages/core/src/runs.ts:1261-1321`, through the fenced writes (`packages/core/src/runs-lease-fencing.ts:109-199`). The SQLite claim: `packages/core/src/sqlite.ts:1626-1637`.

</details>

## Check that it works

The check queues six runs for three workers, then runs a drill: a worker on host-b claims a seventh run and stops answering. To keep the drill short, host-b's lease lasts 1.5 s and the recovering worker's threshold is 200 ms.

<!-- verified-by: examples/docs/how-to/workflows/hw2/scale-out-workers-check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/scale-out-workers-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/scale-out-workers-check.ts -->
```text
3 workers ran 6 runs, 6 distinct
worker-b on host-b claimed ticket 7 and stopped answering
0.4 s later: worker-3 ran 0; ticket 7 is running, leased to host-b
1.8 s later: worker-3 ran 1; ticket 7 is succeeded, recovered by worker-3
```

Every run ran once. Ticket 7 was stale after 200 ms, but worker-3 left it alone while host-b's lease was live, then recovered and ran it once the lease expired. In the check the workers share one process; [Cookbook 40](../../../../examples/cookbook/40-background-job-queue/README.md) runs three worker processes on one store.

## Variations

<!-- tabs -->
<!-- tab: CLI workers -->
Start `omega worker` once per process on the same SQLite store. `--watch` keeps each one polling, and `--idle-timeout-ms 2000` stops it at the first empty poll 2 s after it started:

<!-- verified-by: examples/cookbook/40-background-job-queue/index.test.mjs -->
```bash
node packages/cli/dist/index.js worker --run-store .omega/runs.sqlite --worker-id pool-1 \
  --watch --max-runs 100 --idle-timeout-ms 2000 --poll-ms 100
```

Add `--recover-stale-after-ms <ms>` to one of them. The CLI worker takes no lease store, so recovery uses the run's latest valid `updatedAt` or `startedAt`, with no lease check.
<!-- tab: Workers on several machines -->
The built-in run stores live on one file system. For several machines, implement `DurableRunStore` (with an atomic `claim`) and `DurableRunLeaseStore` over a shared database.
<!-- /tabs -->

<details><summary>Source</summary>

The CLI worker builds its controller with no lease store: `packages/cli/src/cli-main.ts:5933-5937`. `--watch` and `--idle-timeout-ms`: `packages/cli/src/cli-main.ts:5938-5940`, `packages/cli/src/cli-main.ts:5990-5996`, `packages/core/src/runs.ts:1591-1600`. The store interfaces: `packages/core/src/runs.ts:102-130`.

</details>

## If something goes wrong

- **A run stays `running` and nothing takes it back.** No worker has `recoverStaleAfterMs`, the latest valid `updatedAt` or `startedAt` has not reached that age, or the run's lease is unexpired. Wait out `leaseTtlMs`, or check which worker recovers.
- **A run ran twice.** The threshold was shorter than the gap between record updates, a lease expired, or multiple recoverers used a non-atomic store. Recovery can repeat external effects; it is not exactly-once execution. See [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md).

> [!WARNING]
> **Limits.**
> - A recovered run continues after its latest saved tool turn, or starts from its stored input when it has no usable checkpoint. [Details](../../help/known-issues.md#stale-run-recovery-restarts-from-scratch)
> - A worker renews its lease every `heartbeatIntervalMs` (a third of `leaseTtlMs` by default). A worker that stalls for longer than `leaseTtlMs` without a heartbeat, such as one paused in a debugger, can lose its run to another host.

<details><summary>Source</summary>

Each stale run is checked in turn, and one held by a live lease is skipped: `packages/core/src/runs.ts:1327-1340`, `packages/core/src/runs.ts:1379-1389`. The lease is renewed while the run works: `packages/core/src/runs-supervision.ts:134-150`. Runs are listed oldest first: `packages/core/src/sqlite.ts:1582-1587`. Recovery runs the agent again after its latest saved tool turn: `packages/core/src/runs.ts:930-1147`.

</details>

## Related

<!-- cards -->
- [Durable runs](../../orchestration/durable-runs.md#when-a-worker-dies-stale-recovery): stale recovery, leases and delivery guarantees.
- [Durable run options](../../orchestration/durable-runs-options.md#durablerunworkeroptions): every worker option.
- [Run background jobs](run-background-jobs.md): one producer, one worker, and reading results.
- [Cookbook 40](../../../../examples/cookbook/40-background-job-queue/README.md): three CLI workers, and a worker killed mid-run and recovered.
<!-- /cards -->
