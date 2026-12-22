import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DurableRunController, FileDurableRunStore, InMemoryDurableRunLeaseStore,
  InMemoryDurableRunStore, type DurableRunRecord, type DurableRunStore
} from "./runs.js";
import { DurableRunSupervision } from "./runs-supervision.js";
import { SqliteDurableRunStore } from "./sqlite.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { OmegaRuntime } from "./runtime.js";
import type { AgentSpec, RunInput, RunOutput } from "./types.js";

const require = createRequire(import.meta.url);
const START = Date.parse("2026-11-09T00:00:00.000Z");
const agent: AgentSpec = { id: "w4-live", name: "Liveness fixture", instructions: "Synthetic work.", model: "synthetic" };
const directories: string[] = [];
const opened = new Set<SqliteDurableRunStore>();
const supervisors = new Set<DurableRunSupervision>();
type Backend = "memory" | "file" | "sqlite";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function output(sessionId: string): RunOutput {
  return {
    id: "synthetic-output", agentId: agent.id, sessionId, traceId: "synthetic-trace",
    content: "done", messages: [], toolResults: [], learningItems: [], memoriesWritten: []
  };
}

function controller(store: DurableRunStore) {
  const run = vi.fn(async (_agent: AgentSpec, input: RunInput) => output(input.sessionId ?? "synthetic-session"));
  const runs = new DurableRunController({
    store, runtime: { run } as unknown as OmegaRuntime, trace: new InMemoryTraceSink(), heartbeatIntervalMs: 10
  });
  return { runs, run };
}

async function fixture(backend: Backend) {
  if (backend === "memory") {
    const store = new InMemoryDurableRunStore();
    return { store, reader: async () => store };
  }
  const directory = await mkdtemp(join(tmpdir(), "omega-w4-liveness-"));
  directories.push(directory);
  if (backend === "file") {
    const file = join(directory, "runs.json");
    return { store: new FileDurableRunStore(file), reader: async () => new FileDurableRunStore(file) };
  }
  const file = join(directory, "runs.sqlite");
  const reader = async () => {
    const store = await SqliteDurableRunStore.open(file);
    opened.add(store);
    return store;
  };
  return { store: await reader(), reader };
}

function supervise(store: DurableRunStore, claimed: DurableRunRecord) {
  const supervision = new DurableRunSupervision({
    runId: claimed.id, store, leaseTtlMs: 60_000, heartbeatIntervalMs: 10,
    // A spread keeps this test type-correct against BASE too, where the supervisor
    // ignores claim identity. Its RED failure is behavioral, not a missing API.
    ...{ startedAt: claimed.startedAt }
  });
  supervisors.add(supervision);
  return supervision;
}

async function pulse(store: DurableRunStore, claimed: DurableRunRecord) {
  const supervision = supervise(store, claimed);
  await vi.advanceTimersByTimeAsync(10);
  // Drain the exact tick before dispose marks it stopped; real file I/O is not a fake timer.
  await (supervision as unknown as { inFlightTick: Promise<void> | undefined }).inFlightTick;
  // This is the existing public drain: wait for actual file I/O, not a timing sleep.
  await supervision.settle();
  return supervision;
}

beforeEach(() => {
  // Only the heartbeat timer and clock are fake. File locks keep their real I/O and timers.
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(START);
});

afterEach(async () => {
  for (const supervision of supervisors) await supervision.settle();
  supervisors.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const store of opened) store.close();
  opened.clear();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("SQLite durable run heartbeat persistence", () => {
  it("updates the liveness column without rewriting the durable payload", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-w4-sqlite-heartbeat-"));
    directories.push(directory);
    const file = join(directory, "runs.sqlite");
    const store = await SqliteDurableRunStore.open(file);
    opened.add(store);
    const owner = controller(store).runs;
    const queued = await owner.submit(agent, { input: "heartbeat payload" });
    const claimed = await owner.claim(queued.id);
    const sqlite = require("node:sqlite") as {
      DatabaseSync: new (databasePath: string) => {
        prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> };
        close(): void;
      };
    };
    const raw = new sqlite.DatabaseSync(file);
    try {
      const before = raw.prepare("SELECT payload_json, updated_at FROM omega_durable_runs WHERE id = ?").get(queued.id);
      vi.setSystemTime(START + 200);
      const saved = await store.heartbeat(queued.id, claimed.startedAt);
      const after = raw.prepare("SELECT payload_json, updated_at FROM omega_durable_runs WHERE id = ?").get(queued.id);
      expect(after.payload_json).toBe(before.payload_json);
      expect(after.updated_at).toBe(saved.updatedAt);
      expect(saved.updatedAt).toBe(new Date(START + 200).toISOString());
    } finally {
      raw.close();
    }
  });
});

for (const backend of ["memory", "file", "sqlite"] as const) {
  describe(`W4-A09-2 claim-scoped liveness (${backend})`, () => {
    it("persists a successful heartbeat so another store handle cannot recover the live claim", async () => {
      const { store, reader } = await fixture(backend);
      const owner = controller(store).runs;
      const queued = await owner.submit(agent, { input: "still working" }, { metadata: { preserved: true } });
      const claimed = await owner.claim(queued.id);
      vi.setSystemTime(START + 200);
      await pulse(store, claimed);
      const fresh = await reader();
      const { runs: rescuer, run } = controller(fresh);
      expect(await rescuer.dispatchNext({ recoverStaleAfterMs: 100 })).toBeUndefined();
      expect(run).not.toHaveBeenCalled();
      expect(await fresh.get(queued.id)).toEqual({ ...claimed, updatedAt: new Date(START + 210).toISOString() });

      // Once heartbeats stop, recovery must still work at the new liveness threshold.
      vi.setSystemTime(START + 310);
      expect((await rescuer.dispatchNext({ recoverStaleAfterMs: 100 }))?.status).toBe("succeeded");
      expect(run).toHaveBeenCalledTimes(1);
    });

    it("rechecks liveness under the recovery lock after a stale listing races a heartbeat", async () => {
      const { store } = await fixture(backend);
      const owner = controller(store).runs;
      const queued = await owner.submit(agent, { input: "heartbeat wins after scan" });
      const claimed = await owner.claim(queued.id);
      vi.setSystemTime(START + 200);
      const scanned = deferred();
      const resumeScan = deferred();
      const list = store.list.bind(store);
      let held = false;
      store.list = async (status) => {
        const records = await list(status);
        if (status === "running" && !held) {
          held = true;
          scanned.resolve();
          await resumeScan.promise;
        }
        return records;
      };
      const { runs: rescuer, run } = controller(store);
      const recovery = rescuer.dispatchNext({ recoverStaleAfterMs: 100 });
      try {
        await scanned.promise;
        await pulse(store, claimed);
        resumeScan.resolve();
        expect(await recovery).toBeUndefined();
        expect(run).not.toHaveBeenCalled();
        const saved = await store.get(queued.id);
        expect(saved?.startedAt).toBe(claimed.startedAt);
        expect(saved?.status).toBe("running");
        expect(saved?.checkpoints).toEqual([]);
      } finally {
        resumeScan.resolve();
        await recovery;
        store.list = list;
      }
    });

    it("stops an old worker when the run is running again under a different claim without touching that claim", async () => {
      const { store } = await fixture(backend);
      const owner = controller(store).runs;
      const queued = await owner.submit(agent, { input: "old claim" });
      const claimed = await owner.claim(queued.id);
      const supervision = supervise(store, claimed);
      vi.setSystemTime(START + 200);
      const replacement = await controller(store).runs.claimNext({ recoverStaleAfterMs: 100, workerId: "replacement" });
      expect(replacement?.startedAt).not.toBe(claimed.startedAt);
      await vi.advanceTimersByTimeAsync(10);
      await (supervision as unknown as { inFlightTick: Promise<void> | undefined }).inFlightTick;
      await supervision.settle();
      expect(supervision.signal.aborted).toBe(true);
      expect(supervision.stopReason).toEqual({ kind: "superseded", status: "running" });
      expect(await store.get(queued.id)).toEqual(replacement);
    });

    it("does not refresh or resurrect a cancelled record at the next heartbeat", async () => {
      const { store } = await fixture(backend);
      const owner = controller(store).runs;
      const queued = await owner.submit(agent, { input: "cancel control" });
      const claimed = await owner.claim(queued.id);
      const cancelled = await store.update(queued.id, { status: "cancelled" });
      vi.setSystemTime(START + 200);
      const supervision = await pulse(store, claimed);
      expect(supervision.stopReason).toEqual({ kind: "cancelled" });
      expect(await store.get(queued.id)).toEqual(cancelled);
    });
  });
}

describe("W4-A09-2 pending runtime and same-host workers", () => {
  it("does not execute a second runtime while a no-lease worker is successfully heartbeating", async () => {
    const store = new InMemoryDurableRunStore();
    const started = deferred();
    const release = deferred();
    const run = vi.fn(async (_agent: AgentSpec, input: RunInput) => {
      started.resolve();
      await release.promise;
      return output(input.sessionId ?? "synthetic-session");
    });
    const owner = new DurableRunController({
      store, runtime: { run } as unknown as OmegaRuntime, trace: new InMemoryTraceSink(), heartbeatIntervalMs: 10
    });
    const queued = await owner.submit(agent, { input: "slow runtime" });
    const pending = owner.dispatch(queued.id);
    try {
      await started.promise;
      expect(owner.leaseStore).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      const { runs: rescuer, run: duplicate } = controller(store);
      expect(await rescuer.dispatchNext({ recoverStaleAfterMs: 100 })).toBeUndefined();
      expect(duplicate).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(1);
      release.resolve();
      expect((await pending).status).toBe("succeeded");
    } finally {
      release.resolve();
      await pending;
    }
  });

  it("honors a live same-host lease, but recovers when that lease expires", async () => {
    const store = new InMemoryDurableRunStore();
    const leases = new InMemoryDurableRunLeaseStore();
    const runtime = { run: async () => output("synthetic-session") } as unknown as OmegaRuntime;
    const owner = new DurableRunController({ store, runtime, leaseStore: leases, leaseTtlMs: 60_000, trace: new InMemoryTraceSink() });
    const rescuer = new DurableRunController({ store, runtime, leaseStore: leases, trace: new InMemoryTraceSink() });
    const queued = await owner.submit(agent, { input: "another worker on this host" });
    const claimed = await owner.claim(queued.id);
    expect((await leases.readLease(queued.id))?.host).toBe(hostname());
    vi.setSystemTime(START + 200);
    expect(await rescuer.claimNext({ recoverStaleAfterMs: 100 })).toBeUndefined();
    expect(await store.get(queued.id)).toEqual(claimed);
    vi.setSystemTime(START + 60_000);
    expect((await rescuer.claimNext({ recoverStaleAfterMs: 100 }))?.id).toBe(queued.id);
  });
});
