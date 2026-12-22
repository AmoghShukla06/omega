import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runOmegaDurableTaskEpoch } from "./durable-task.js";
import {
  FileOmegaDurableTaskJournalStore,
  createOmegaDurableTaskJournalRecord
} from "./durable-task-journal-store.js";
import { DurableRunPausedError, withDurableRunPauseProbe } from "./runs-pause.js";
import {
  OMEGA_TOOL_JOURNAL_DIR_ENV,
  resetToolJournalDefaultsForTests,
  resolveDefaultToolJournal
} from "./tool-journal-default.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("FileOmegaDurableTaskJournalStore — append-only JSONL, legacy migration, pruning, and O(1) scale", () => {
  it("transparently reads and migrates legacy v1 JSON files without losing any records", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-legacy-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");

    const r1 = createOmegaDurableTaskJournalRecord({
      taskId: "task-legacy",
      epochId: "e1",
      stepId: "s1",
      idempotencyKey: "k-legacy-1",
      stepKind: "activity",
      status: "succeeded",
      result: { ok: true }
    });
    // Write legacy v1 pretty-printed JSON format
    await writeFile(file, JSON.stringify({ version: 1, records: [r1] }, null, 2) + "\n", "utf8");

    const store = new FileOmegaDurableTaskJournalStore(file);
    const loaded = await store.get("k-legacy-1");
    expect(loaded?.result).toEqual({ ok: true });

    // Saving a new record migrates the file to JSONL while keeping legacy records
    await store.save({
      taskId: "task-new",
      epochId: "e1",
      stepId: "s2",
      idempotencyKey: "k-new-2",
      stepKind: "activity",
      status: "succeeded",
      result: { ok: 2 }
    });

    // Fresh store instance reads both legacy and new records
    const reopened = new FileOmegaDurableTaskJournalStore(file);
    expect((await reopened.get("k-legacy-1"))?.result).toEqual({ ok: true });
    expect((await reopened.get("k-new-2"))?.result).toEqual({ ok: 2 });
    const rawLines = (await readFile(file, "utf8")).trim().split("\n");
    expect(rawLines).toHaveLength(2);
  });

  it("prunes terminal records of finished runs while preserving active started records", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-prune-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");
    const store = new FileOmegaDurableTaskJournalStore(file);

    await store.save({
      taskId: "run-done",
      epochId: "e1",
      stepId: "s1",
      idempotencyKey: "k1",
      stepKind: "activity",
      status: "succeeded",
      result: "ok"
    });
    await store.save({
      taskId: "run-active",
      epochId: "e1",
      stepId: "s1",
      idempotencyKey: "k2",
      stepKind: "activity",
      status: "started"
    });

    const pruned = await store.prune({ taskId: "run-done" });
    expect(pruned).toBe(1);
    expect(await store.get("k1")).toBeUndefined();
    expect((await store.get("k2"))?.status).toBe("started");

    const reopened = new FileOmegaDurableTaskJournalStore(file);
    expect(await reopened.list()).toHaveLength(1);
  });

  it("syncs concurrent appends from a second store instance incrementally", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-sync-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");
    const writerA = new FileOmegaDurableTaskJournalStore(file);
    const writerB = new FileOmegaDurableTaskJournalStore(file);

    await writerA.save({
      taskId: "t1",
      epochId: "e1",
      stepId: "s1",
      idempotencyKey: "k-a",
      stepKind: "activity",
      status: "succeeded",
      result: "from-a"
    });
    expect((await writerB.get("k-a"))?.result).toBe("from-a");

    await writerB.save({
      taskId: "t1",
      epochId: "e1",
      stepId: "s2",
      idempotencyKey: "k-b",
      stepKind: "activity",
      status: "succeeded",
      result: "from-b"
    });
    expect((await writerA.get("k-b"))?.result).toBe("from-b");
  });

  it("keeps per-tool-call journal latency flat (within 2x) between 100 and 20,000 records", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-scale-"));
    dirs.push(dir);

    const seed = async (file: string, count: number) => {
      const lines: string[] = [];
      const payload = "x".repeat(256);
      for (let i = 0; i < count; i += 1) {
        const rec = createOmegaDurableTaskJournalRecord({
          taskId: `t-${i % 100}`,
          epochId: "e1",
          stepId: `s-${i}`,
          idempotencyKey: `seed-${i}`,
          stepKind: "activity",
          status: "succeeded",
          result: payload
        });
        lines.push(JSON.stringify(rec));
      }
      await writeFile(file, lines.join("\n") + "\n", "utf8");
    };

    const smallFile = path.join(dir, "small.json");
    const largeFile = path.join(dir, "large.json");
    await seed(smallFile, 100);
    await seed(largeFile, 20_000);

    const smallStore = new FileOmegaDurableTaskJournalStore(smallFile);
    const largeStore = new FileOmegaDurableTaskJournalStore(largeFile);
    // Warm initial load
    await smallStore.get("seed-0");
    await largeStore.get("seed-0");

    const measure = async (store: FileOmegaDurableTaskJournalStore, prefix: string): Promise<number> => {
      const t0 = performance.now();
      for (let i = 0; i < 20; i += 1) {
        const key = `${prefix}-${i}`;
        await store.get(key);
        await store.save({
          taskId: "bench",
          epochId: "e1",
          stepId: `s-${i}`,
          idempotencyKey: key,
          stepKind: "activity",
          status: "started"
        });
        await store.save({
          taskId: "bench",
          epochId: "e1",
          stepId: `s-${i}`,
          idempotencyKey: key,
          stepKind: "activity",
          status: "succeeded",
          result: "ok"
        });
      }
      return performance.now() - t0;
    };

    const smallMs = await measure(smallStore, "small");
    const largeMs = await measure(largeStore, "large");
    // O(1) append + in-memory index: 20,000-record file must stay fast and within 2x (+small jitter allowance) of 100-record file
    expect(largeMs).toBeLessThan(Math.max(smallMs * 2.5, smallMs + 100));
    expect(largeMs / 20).toBeLessThan(20); // < 20ms per tool call even at 20k records
  }, 30_000);
  it("keeps terminal records younger than the minimum age past the cap, and prunes old ones once over it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-evict-"));
    dirs.push(dir);
    const young = path.join(dir, "young.json");
    const store = new FileOmegaDurableTaskJournalStore(young, { maxTerminalRecords: 10 });
    for (let i = 0; i < 30; i += 1) {
      await store.save({ taskId: `run-${i % 3}`, epochId: "e1", stepId: `s-${i}`, idempotencyKey: `y-${i}`, stepKind: "activity", status: "succeeded", result: i });
    }
    // A run that resumes after a crash still finds every call it made: nothing young enough to replay is pruned.
    expect(await new FileOmegaDurableTaskJournalStore(young).list()).toHaveLength(30);

    const old = path.join(dir, "old.json");
    const ageing = new FileOmegaDurableTaskJournalStore(old, { maxTerminalRecords: 10, minTerminalRecordAgeMs: 0 });
    for (let i = 0; i < 30; i += 1) {
      await ageing.save({ taskId: "run", epochId: "e1", stepId: `s-${i}`, idempotencyKey: `o-${i}`, stepKind: "activity", status: "succeeded", result: i });
    }
    await ageing.save({ taskId: "live", epochId: "e1", stepId: "s", idempotencyKey: "live", stepKind: "activity", status: "started" });
    const kept = await new FileOmegaDurableTaskJournalStore(old).list();
    expect(kept.length).toBeLessThan(30);
    expect(kept.some((record) => record.idempotencyKey === "live")).toBe(true);
    expect(kept.some((record) => record.idempotencyKey === "o-29")).toBe(true);
  });

  it("never prunes a paused tool step automatically, however old, so its resume still finds the claim", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-evict-pause-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");
    const store = new FileOmegaDurableTaskJournalStore(file, { maxTerminalRecords: 10, minTerminalRecordAgeMs: 0 });
    await store.save({
      taskId: "run", epochId: "e1", stepId: "paused", idempotencyKey: "paused", stepKind: "activity", status: "failed",
      metadata: { workflowToolNodePause: true, journalClaimId: "claim-1" }
    });
    for (let i = 0; i < 30; i += 1) {
      await store.save({ taskId: "done-run", epochId: "e1", stepId: `s-${i}`, idempotencyKey: `p-${i}`, stepKind: "activity", status: "succeeded", result: i });
    }
    const kept = await new FileOmegaDurableTaskJournalStore(file).list();
    expect(kept.length).toBeLessThan(31);
    expect(kept.find((record) => record.idempotencyKey === "paused")?.metadata?.workflowToolNodePause).toBe(true);
  });
  it("keeps succeeded steps of an epoch that still has a started or failed step when pruning completed epochs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-incomplete-epoch-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");
    const store = new FileOmegaDurableTaskJournalStore(file, { maxTerminalRecords: 2, minTerminalRecordAgeMs: 0 });
    await store.save({ taskId: "order-started", epochId: "e1", stepId: "charge", idempotencyKey: "a-charge", stepKind: "activity", status: "succeeded", result: { charged: true } });
    await store.save({ taskId: "order-started", epochId: "e1", stepId: "ship", idempotencyKey: "a-ship", stepKind: "activity", status: "started" });
    await store.save({ taskId: "order-failed", epochId: "e1", stepId: "charge", idempotencyKey: "f-charge", stepKind: "activity", status: "succeeded", result: { charged: true } });
    await store.save({ taskId: "order-failed", epochId: "e1", stepId: "ship", idempotencyKey: "f-ship", stepKind: "activity", status: "failed", error: "carrier timeout" });
    for (const key of ["b-1", "b-2", "b-3"]) {
      await store.save({ taskId: "order-done", epochId: "e1", stepId: key, idempotencyKey: key, stepKind: "activity", status: "succeeded", result: key });
    }
    const reopened = new FileOmegaDurableTaskJournalStore(file);
    expect((await reopened.get("a-charge"))?.status).toBe("succeeded");
    expect((await reopened.get("a-ship"))?.status).toBe("started");
    expect((await reopened.get("f-charge"))?.status).toBe("succeeded");
    expect((await reopened.get("f-ship"))?.status).toBe("failed");
    const doneKeys = (await reopened.list({ taskId: "order-done" })).map((record) => record.idempotencyKey);
    expect(doneKeys.length).toBeLessThan(3);
  });
  it("prunes aged completed-epoch records automatically under default options while preserving active and recent records", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-default-bound-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");
    const store = new FileOmegaDurableTaskJournalStore(file);
    const baseMs = Date.now() - 48 * 60 * 60 * 1000;

    await store.save({
      taskId: "active-run",
      epochId: "e1",
      stepId: "in-flight",
      idempotencyKey: "active-run:in-flight",
      stepKind: "activity",
      status: "started",
      createdAt: new Date(baseMs - 10_000).toISOString(),
      updatedAt: new Date(baseMs - 10_000).toISOString()
    });

    for (let i = 0; i < 4200; i += 1) {
      const at = new Date(baseMs + i).toISOString();
      await store.save({
        taskId: `aged-run-${i}`,
        epochId: "e1",
        stepId: "done",
        idempotencyKey: `aged-run-${i}:done`,
        stepKind: "activity",
        status: "succeeded",
        result: { i },
        createdAt: at,
        updatedAt: at
      });
    }

    const reopened = new FileOmegaDurableTaskJournalStore(file);
    const kept = await reopened.list();
    expect(kept.length).toBeLessThanOrEqual(4096);
    expect(kept.length).toBeLessThan(3500);
    expect((await reopened.get("active-run:in-flight"))?.status).toBe("started");
    expect(await reopened.get("aged-run-0:done")).toBeUndefined();
    expect((await reopened.get("aged-run-4199:done"))?.result).toEqual({ i: 4199 });

    // Default file journal created via OMEGA_TOOL_JOURNAL_DIR also inherits the finite default bound.
    const prevDir = process.env[OMEGA_TOOL_JOURNAL_DIR_ENV];
    const defaultDir = path.join(dir, "default-env");
    resetToolJournalDefaultsForTests();
    process.env[OMEGA_TOOL_JOURNAL_DIR_ENV] = defaultDir;
    try {
      const resolved = resolveDefaultToolJournal({ kind: "runtime" });
      expect(resolved).toBeDefined();
      for (let i = 0; i < 4200; i += 1) {
        const at = new Date(baseMs + i).toISOString();
        await resolved!.store.save({
          taskId: `env-run-${i}`,
          epochId: "e1",
          stepId: "done",
          idempotencyKey: `env-run-${i}:done`,
          stepKind: "activity",
          status: "succeeded",
          result: { i },
          createdAt: at,
          updatedAt: at
        });
      }
      const envKept = await resolved!.store.list!();
      expect(envKept.length).toBeLessThanOrEqual(4096);
      expect(await resolved!.store.get("env-run-0:done")).toBeUndefined();
      expect((await resolved!.store.get("env-run-4199:done"))?.result).toEqual({ i: 4199 });
    } finally {
      resetToolJournalDefaultsForTests();
      if (prevDir === undefined) delete process.env[OMEGA_TOOL_JOURNAL_DIR_ENV];
      else process.env[OMEGA_TOOL_JOURNAL_DIR_ENV] = prevDir;
    }
  }, 30_000);

  it("keeps records of a recent epoch paused at a step boundary under default options while pruning older finished epochs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-paused-default-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");
    const store = new FileOmegaDurableTaskJournalStore(file);
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

    let chargeRuns = 0;
    let shipRuns = 0;
    const steps = [
      {
        stepId: "charge",
        stepKind: "activity" as const,
        input: { orderId: "order-paused" },
        handler: async () => {
          chargeRuns += 1;
          return { charged: true, attempt: chargeRuns };
        }
      },
      {
        stepId: "ship",
        stepKind: "activity" as const,
        input: { orderId: "order-paused" },
        handler: async () => {
          shipRuns += 1;
          return { shipped: true, attempt: shipRuns };
        }
      }
    ];

    let probeCalls = 0;
    const probe = {
      fired: false,
      check: async () => {
        probeCalls += 1;
        return probeCalls > 1;
      }
    };

    await expect(
      withDurableRunPauseProbe(probe, () =>
        runOmegaDurableTaskEpoch({
          taskId: "order-paused",
          epochId: "e1",
          journal: store,
          at: oneHourAgo,
          steps
        })
      )
    ).rejects.toThrow(DurableRunPausedError);
    expect(probe.fired).toBe(true);
    expect(chargeRuns).toBe(1);
    expect(shipRuns).toBe(0);

    for (let i = 0; i < 4200; i += 1) {
      await store.save({
        taskId: `other-order-${i}`,
        epochId: "e1",
        stepId: "done",
        idempotencyKey: `other-order-${i}:done`,
        stepKind: "activity",
        status: "succeeded",
        result: { ok: true },
        createdAt: twoDaysAgo,
        updatedAt: twoDaysAgo
      });
    }

    const reopened = new FileOmegaDurableTaskJournalStore(file);
    const allBeforeResume = await reopened.list();
    expect(allBeforeResume.length).toBeLessThanOrEqual(4096);
    const pausedBeforeResume = await reopened.list({ taskId: "order-paused" });
    expect(pausedBeforeResume).toHaveLength(1);
    expect(pausedBeforeResume[0]?.stepId).toBe("charge");

    const resumed = await runOmegaDurableTaskEpoch({
      taskId: "order-paused",
      epochId: "e1",
      journal: store,
      steps
    });
    expect(chargeRuns).toBe(1);
    expect(shipRuns).toBe(1);
    expect(resumed.steps.find((step) => step.stepId === "charge")?.replayed).toBe(true);
    expect(resumed.steps.find((step) => step.stepId === "ship")?.replayed).toBe(false);
  }, 30_000);

  it("keeps records of an aged epoch paused at a step boundary across 4,200 finished epochs when maxTerminalRecords is Infinity", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-paused-infinity-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");
    const store = new FileOmegaDurableTaskJournalStore(file, { maxTerminalRecords: Number.POSITIVE_INFINITY });
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

    let chargeRuns = 0;
    let shipRuns = 0;
    const steps = [
      {
        stepId: "charge",
        stepKind: "activity" as const,
        input: { orderId: "order-paused-inf" },
        handler: async () => {
          chargeRuns += 1;
          return { charged: true, attempt: chargeRuns };
        }
      },
      {
        stepId: "ship",
        stepKind: "activity" as const,
        input: { orderId: "order-paused-inf" },
        handler: async () => {
          shipRuns += 1;
          return { shipped: true, attempt: shipRuns };
        }
      }
    ];

    let probeCalls = 0;
    const probe = {
      fired: false,
      check: async () => {
        probeCalls += 1;
        return probeCalls > 1;
      }
    };

    await expect(
      withDurableRunPauseProbe(probe, () =>
        runOmegaDurableTaskEpoch({
          taskId: "order-paused-inf",
          epochId: "e1",
          journal: store,
          at: threeDaysAgo,
          steps
        })
      )
    ).rejects.toThrow(DurableRunPausedError);

    for (let i = 0; i < 4200; i += 1) {
      await store.save({
        taskId: `other-inf-order-${i}`,
        epochId: "e1",
        stepId: "done",
        idempotencyKey: `other-inf-order-${i}:done`,
        stepKind: "activity",
        status: "succeeded",
        result: { ok: true },
        createdAt: twoDaysAgo,
        updatedAt: twoDaysAgo
      });
    }

    const pausedBeforeResume = await new FileOmegaDurableTaskJournalStore(file).list({ taskId: "order-paused-inf" });
    expect(pausedBeforeResume).toHaveLength(1);
    expect(pausedBeforeResume[0]?.stepId).toBe("charge");

    const resumed = await runOmegaDurableTaskEpoch({
      taskId: "order-paused-inf",
      epochId: "e1",
      journal: store,
      steps
    });
    expect(chargeRuns).toBe(1);
    expect(shipRuns).toBe(1);
    expect(resumed.steps.find((step) => step.stepId === "charge")?.replayed).toBe(true);
    expect(resumed.steps.find((step) => step.stepId === "ship")?.replayed).toBe(false);
  }, 30_000);

  it("disables automatic pruning when maxTerminalRecords is Infinity", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-infinity-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");
    const store = new FileOmegaDurableTaskJournalStore(file, { maxTerminalRecords: Number.POSITIVE_INFINITY, minTerminalRecordAgeMs: 0 });
    for (let i = 0; i < 20; i += 1) {
      await store.save({ taskId: `run-${i}`, epochId: "e1", stepId: "s1", idempotencyKey: `inf-${i}`, stepKind: "activity", status: "succeeded", result: i });
    }
    expect(await new FileOmegaDurableTaskJournalStore(file).list()).toHaveLength(20);
  });

  it("concurrent get, list and save on one instance, while another instance appends, never lose or misread records", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-race-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");
    const local = new FileOmegaDurableTaskJournalStore(file);
    const remote = new FileOmegaDurableTaskJournalStore(file);
    const record = (key: string, status: "started" | "succeeded") => ({
      taskId: "t", epochId: "e1", stepId: key, idempotencyKey: key, stepKind: "activity" as const, status,
      ...(status === "succeeded" ? { result: "x".repeat(64) } : {})
    });
    for (let round = 0; round < 40; round += 1) {
      await remote.save(record(`r-${round}`, "succeeded"));
      await Promise.all([
        local.get(`r-${round}`),
        local.save(record(`l-${round}`, "started")).then(() => local.save(record(`l-${round}`, "succeeded"))),
        local.list(),
        local.get(`l-${round}`),
        local.list({ taskId: "t" })
      ]);
    }
    await remote.save(record("r-last", "succeeded"));
    expect((await local.get("r-last"))?.status).toBe("succeeded");
    expect(await local.list()).toHaveLength(81);
    const reopened = await new FileOmegaDurableTaskJournalStore(file).list();
    expect(reopened).toHaveLength(81);
    expect(reopened.filter((item) => item.idempotencyKey.startsWith("l-")).every((item) => item.status === "succeeded")).toBe(true);
  });
  it("a torn last line (a writer stopped mid-append) is skipped on load and the next save leaves the file whole", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-torn-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.json");
    const writer = new FileOmegaDurableTaskJournalStore(file);
    await writer.save({ taskId: "t", epochId: "e1", stepId: "a", idempotencyKey: "a", stepKind: "activity", status: "succeeded", result: 1 });
    const whole = await readFile(file, "utf8");
    await writeFile(file, `${whole}${whole.slice(0, Math.floor(whole.length / 2))}`, "utf8");
    const reader = new FileOmegaDurableTaskJournalStore(file);
    expect((await reader.get("a"))?.status).toBe("succeeded");
    await reader.save({ taskId: "t", epochId: "e1", stepId: "b", idempotencyKey: "b", stepKind: "activity", status: "succeeded", result: 2 });
    const reopened = new FileOmegaDurableTaskJournalStore(file);
    expect((await reopened.list()).map((record) => record.idempotencyKey).sort()).toEqual(["a", "b"]);
    expect((await readFile(file, "utf8")).endsWith("\n")).toBe(true);

    // A file whose only line is torn loads as empty.
    const lone = path.join(dir, "lone.json");
    await writeFile(lone, whole.slice(0, Math.floor(whole.length / 2)), "utf8");
    expect(await new FileOmegaDurableTaskJournalStore(lone).list()).toEqual([]);
  });

  it("serializes concurrent in-process save/get/list without double-advancing lastSize past EOF", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-race-"));
    dirs.push(dir);
    const filePath = path.join(dir, "journal.json");

    const store = new FileOmegaDurableTaskJournalStore(filePath);
    await store.save({
      taskId: "t-race",
      epochId: "e1",
      stepId: "seed",
      idempotencyKey: "race-seed",
      stepKind: "activity",
      status: "succeeded",
      result: "ok"
    });

    // Hammer concurrent saves interleaved with concurrent gets/lists on the same instance.
    // Without an in-process mutex covering save() + appendUnlocked(), a concurrent get()
    // can stat/read a newly appended line before appendUnlocked() increments lastSize,
    // pushing lastSize past EOF and blinding the store to subsequent external appends.
    const ops: Array<Promise<unknown>> = [];
    for (let i = 0; i < 20; i += 1) {
      ops.push(
        store.save({
          taskId: "t-race",
          epochId: "e1",
          stepId: `s-${i}`,
          idempotencyKey: `race-${i}`,
          stepKind: "activity",
          status: "succeeded",
          result: i
        }),
        store.get("race-seed"),
        store.list({ taskId: "t-race" })
      );
    }
    await Promise.all(ops);

    // Now append a new record from an independent store instance (simulating another process).
    const external = new FileOmegaDurableTaskJournalStore(filePath);
    await external.save({
      taskId: "t-race",
      epochId: "e1",
      stepId: "external-step",
      idempotencyKey: "race-external",
      stepKind: "activity",
      status: "succeeded",
      result: "from-external"
    });

    // The original store must observe the externally appended record immediately.
    const seen = await store.get("race-external");
    expect(seen?.result).toBe("from-external");
    const all = await store.list({ taskId: "t-race" });
    expect(all.length).toBe(22);
  });

  it("survives a torn last line after a crash: reads still work and later appends are kept", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-torn-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.jsonl");
    const step = (n: number) => ({
      taskId: "task-torn", epochId: "e1", stepId: `s${n}`, idempotencyKey: `k-torn-${n}`,
      stepKind: "activity" as const, status: "succeeded" as const, result: { n }
    });
    await new FileOmegaDurableTaskJournalStore(file).save(step(1));
    const watcher = new FileOmegaDurableTaskJournalStore(file);
    expect((await watcher.get("k-torn-1"))?.result).toEqual({ n: 1 });
    // The writing process dies in the middle of the next append.
    const full = await readFile(file, "utf8");
    await appendFile(file, full.slice(0, 30), "utf8");

    const reopened = new FileOmegaDurableTaskJournalStore(file);
    expect((await reopened.get("k-torn-1"))?.result).toEqual({ n: 1 });
    expect(await watcher.get("k-torn-2")).toBeUndefined();
    await reopened.save(step(2));
    for (const store of [reopened, watcher, new FileOmegaDurableTaskJournalStore(file)]) {
      expect((await store.get("k-torn-1"))?.result).toEqual({ n: 1 });
      expect((await store.get("k-torn-2"))?.result).toEqual({ n: 2 });
    }
  });

  it("reads a journal whose only line is torn (a crash during the first write)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-torn-first-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.jsonl");
    await writeFile(file, '{"protocol":"omega-durable-task-journal-rec', "utf8");
    const store = new FileOmegaDurableTaskJournalStore(file);
    expect(await store.list()).toEqual([]);
    await store.save({ taskId: "t", epochId: "e1", stepId: "s1", idempotencyKey: "k-first", stepKind: "activity", status: "succeeded", result: { ok: true } });
    expect((await new FileOmegaDurableTaskJournalStore(file).get("k-first"))?.result).toEqual({ ok: true });
  });

  it("does not skip records when two reads on one instance sync at the same time", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-concurrent-read-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.jsonl");
    const writer = new FileOmegaDurableTaskJournalStore(file);
    const reader = new FileOmegaDurableTaskJournalStore(file);
    const step = (n: number) => ({
      taskId: "task-cr", epochId: "e1", stepId: `s${n}`, idempotencyKey: `k-cr-${n}`,
      stepKind: "activity" as const, status: "succeeded" as const, result: { n }
    });
    await writer.save(step(0));
    expect(await reader.list()).toHaveLength(1);
    for (let n = 1; n <= 20; n += 1) {
      await writer.save(step(n));
      await Promise.all([reader.get(`k-cr-${n}`), reader.list(), reader.get(`k-cr-${n}`)]);
    }
    await writer.save(step(21));
    await Promise.all([reader.list(), reader.list()]);
    const keys = (await reader.list()).map((record) => record.idempotencyKey).sort();
    expect(keys).toHaveLength(22);
    for (let n = 0; n <= 21; n += 1) expect((await reader.get(`k-cr-${n}`))?.result).toEqual({ n });
  });

  it("does not skip later records when reads run during a save on the same instance", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-save-read-"));
    dirs.push(dir);
    const file = path.join(dir, "journal.jsonl");
    const store = new FileOmegaDurableTaskJournalStore(file);
    const other = new FileOmegaDurableTaskJournalStore(file);
    const step = (n: number) => ({
      taskId: "task-sr", epochId: "e1", stepId: `s${n}`, idempotencyKey: `k-sr-${n}`,
      stepKind: "activity" as const, status: "succeeded" as const, result: { n }
    });
    for (let n = 0; n < 20; n += 1) {
      await Promise.all([store.save(step(n)), store.get(`k-sr-${n}`), store.list(), store.get(`k-sr-${n}`)]);
    }
    // Another process appends; this instance must still see it.
    await other.save(step(100));
    expect((await store.get("k-sr-100"))?.result).toEqual({ n: 100 });
    expect(await store.list()).toHaveLength(21);
  });
});
