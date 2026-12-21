// The manager's heartbeat on a store with `renewAsync` (the Postgres store): renewals run without holding
// the process, a tick never stacks on one still out, and an answer is applied only to the lease it renewed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTenantLeaseManager } from "./manager.js";
import { createTenantLeaseSqliteStore } from "./sqlite-store.js";
import type { TenantLeaseStore } from "./types.js";

function deferredStore() {
  const base = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const counts = { renew: 0, renewAsync: 0 };
  const pending: Array<{ tenantId: string; answer: (mode?: "refuse") => void }> = [];
  const store: TenantLeaseStore = {
    kind: base.kind,
    supportsMultiWriter: base.supportsMultiWriter,
    acquire: (input) => base.acquire(input),
    renew: (input) => {
      counts.renew += 1;
      return base.renew(input);
    },
    renewAsync: (input) => {
      counts.renewAsync += 1;
      // The statement runs when it is sent (one connection runs statements in order); only the answer waits.
      const renewed = base.renew(input);
      return new Promise((resolve) => {
        pending.push({
          tenantId: input.tenantId,
          answer: (mode) => resolve(mode === "refuse" ? undefined : renewed),
        });
      });
    },
    release: (input) => base.release(input),
    read: (tenantId) => base.read(tenantId),
    appendFenced: (input) => base.appendFenced(input),
    readFenced: (tenantId, afterSeq) => base.readFenced(tenantId, afterSeq),
    close: () => base.close(),
  };
  return { store, counts, pending, base };
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe("tenant lease heartbeat on a store with renewAsync", () => {
  let now = 1_000;
  beforeEach(() => {
    vi.useFakeTimers();
    now = 1_000;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renews through renewAsync, skips a tick while renewals are out, and extends the lease when answered", async () => {
    const { store, counts, pending } = deferredStore();
    const manager = createTenantLeaseManager({
      store,
      ownerId: "server-a",
      ttlMs: 3_000,
      renewIntervalMs: 1_000,
      clock: () => now,
    });
    manager.acquire("t1");
    const first = manager.held()[0]!.expiresAtMs;
    manager.startHeartbeat();
    now += 1_000;
    vi.advanceTimersByTime(1_000);
    expect(counts).toEqual({ renew: 0, renewAsync: 1 });
    now += 1_000;
    vi.advanceTimersByTime(1_000);
    expect(counts.renewAsync).toBe(1);
    pending.shift()!.answer();
    await flush();
    expect(manager.held()[0]!.expiresAtMs).toBeGreaterThan(first);
    now += 1_000;
    vi.advanceTimersByTime(1_000);
    expect(counts.renewAsync).toBe(2);
    manager.stopHeartbeat();
  });

  it("a tenant released while an earlier tenant's renewal is out is not renewed with its old token", async () => {
    const { store, counts, pending, base } = deferredStore();
    const manager = createTenantLeaseManager({
      store,
      ownerId: "server-a",
      ttlMs: 3_000,
      renewIntervalMs: 1_000,
      clock: () => now,
    });
    manager.acquire("t-first");
    manager.acquire("t-second");
    manager.startHeartbeat();
    vi.advanceTimersByTime(1_000);
    expect(counts.renewAsync).toBe(1);
    manager.release("t-second");
    pending.shift()!.answer();
    await flush();
    expect(counts.renewAsync).toBe(1);
    expect(base.read("t-second")?.expiresAtMs).toBe(0);
    expect(manager.isHeld("t-first")).toBe(true);
    manager.stopHeartbeat();
  });

  it("a tenant released while its renewal is out stays released, and a refused renewal drops the tenant", async () => {
    const { store, pending } = deferredStore();
    const lost: Array<[string, string]> = [];
    const manager = createTenantLeaseManager({
      store,
      ownerId: "server-a",
      ttlMs: 3_000,
      renewIntervalMs: 1_000,
      clock: () => now,
      onFenced: (tenantId, reason) => lost.push([tenantId, reason]),
    });
    manager.acquire("t-released");
    manager.acquire("t-refused");
    manager.startHeartbeat();
    vi.advanceTimersByTime(1_000);
    const released = pending.shift()!;
    expect(released.tenantId).toBe("t-released");
    manager.release("t-released");
    released.answer();
    await flush();
    expect(manager.isHeld("t-released")).toBe(false);
    const refused = pending.shift()!;
    expect(refused.tenantId).toBe("t-refused");
    refused.answer("refuse");
    await flush();
    expect(manager.isHeld("t-refused")).toBe(false);
    expect(lost).toEqual([
      ["t-released", "released"],
      ["t-refused", "renew_refused"],
    ]);
    manager.stopHeartbeat();
  });
});
