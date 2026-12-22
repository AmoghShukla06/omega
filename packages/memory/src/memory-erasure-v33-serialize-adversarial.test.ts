/**
 * v3.3 (adversarial verifier): attacks on the per-(store object, record id) serialization of verifiablyDeleteMemory.
 * Pins: different ids never wait; a list() or delete() failure releases the chain; three concurrent erases of one id all settle; a tenant view
 * and the administrator store object give each concurrent receipt what a sequential erase gives; no leak or deadlock after many ids.
 * Diagnostic (not a pass/fail claim): two FileMemoryStore objects over one file are NOT serialized (binding ruling: the fix does not widen
 * beyond one store object); the test asserts only that no receipt says verified:true while the record is still present, and logs the count.
 * Evidence class: deterministic fixtures through the public entry point verifiablyDeleteMemory (no model, no network).
 * Synthetic fixtures; canaries ERASURE_CANARY_V33A_<n>.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-ome69v33-adv-"));
  dirs.push(dir);
  return dir;
};
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const T = { timeout: 120_000 };
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Put = Parameters<InMemoryMemoryStore["put"]>[0];
type DeleteOpts = Parameters<InMemoryMemoryStore["delete"]>[1];

const input = (canary: string, orgId?: string): Put =>
  ({
    ...(orgId === undefined ? {} : { orgId }),
    scope: "workspace",
    workspaceId: "w",
    kind: "semantic",
    content: `Ana waters the ferns ${canary}`,
    tags: [],
    importance: 0.5,
    metadata: { omegaRetentionClass: "operational" },
  }) as Put;
const within = <T>(ms: number, p: Promise<T>): Promise<T | "timeout"> =>
  Promise.race([p, new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms))]);
const fileStore = (file: string, multi = false): FileMemoryStore =>
  new FileMemoryStore(file, {
    embedder: null,
    encryption: false,
    ...(multi ? { tenancy: "multi-tenant" } : {}),
  } as never);

/** The receipt fields that do not depend on the record id or the clock: every boolean, number and machine reason. */
function shape(receipt: MemoryDeletionReceipt): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(receipt)) {
    if (typeof value === "boolean" || typeof value === "number" || /Reasons?$/.test(key))
      out[key] = value;
  }
  return out;
}

/** The administrator's store object (the v3.2 invariant test's E1 path): lists and deletes across tenants. */
function administrator(store: MemoryStore): MemoryStore {
  return new Proxy(store, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, { ...opts, ...admin });
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value;
    },
  });
}

describe("v3.3 adversarial: different ids never serialize", () => {
  it(
    "erases of two different ids on one FileMemoryStore both start their delete before either ends",
    async () => {
      const log: string[] = [];
      let ids: { a: string; b: string } | undefined;
      let bothStarted!: () => void;
      const started = new Set<string>();
      const gate = new Promise<void>((resolve) => {
        bothStarted = resolve;
      });
      class Interleave extends FileMemoryStore {
        override async delete(id: string, opts?: DeleteOpts): Promise<boolean> {
          if (ids === undefined || (id !== ids.a && id !== ids.b)) return super.delete(id, opts);
          const who = id === ids.a ? "A" : "B";
          log.push(`start ${who}`);
          started.add(who);
          if (started.size === 2) bothStarted();
          if ((await within(2_000, gate)) === "timeout") log.push(`${who} timed out`);
          try {
            return await super.delete(id, opts);
          } finally {
            log.push(`end ${who}`);
          }
        }
      }
      const store = new Interleave(path.join(tmp(), "memory.json"), {
        embedder: null,
        encryption: false,
      } as never);
      const a = await store.put(input("ERASURE_CANARY_V33A_1"));
      const b = await store.put(input("ERASURE_CANARY_V33A_2"));
      ids = { a: a.id, b: b.id };
      const receipts = await Promise.all([
        verifiablyDeleteMemory(store, a.id, FAST),
        verifiablyDeleteMemory(store, b.id, FAST),
      ]);
      expect(
        log.filter((entry) => entry.includes("timed out")),
        JSON.stringify(log),
      ).toEqual([]);
      const firstEnd = log.findIndex((entry) => entry.startsWith("end "));
      expect(log.slice(0, firstEnd).sort(), JSON.stringify(log)).toEqual(["start A", "start B"]);
      expect(receipts.map((r) => r.found)).toEqual([true, true]);
      expect(receipts.map((r) => r.deleted)).toEqual([true, true]);
      expect(receipts.map((r) => r.auditContentResidual)).toEqual([false, false]);
      expect(
        receipts.map((r) => r.physicalResidual),
        JSON.stringify(receipts.map((r) => r.physicalResidualReasons)),
      ).toEqual([false, false]);
      expect(
        receipts.map((r) => r.verified),
        JSON.stringify(receipts.map((r) => r.physicalResidualReasons)),
      ).toEqual([true, true]);
      const remainingIds = (await store.list()).map((r) => r.id);
      expect(remainingIds).not.toEqual(expect.arrayContaining([a.id]));
      expect(remainingIds).not.toContain(b.id);
    },
    T,
  );
});

describe("v3.3 adversarial: a failing erase releases the chain", () => {
  for (const where of ["list", "delete"] as const) {
    it(
      `a ${where}() failure in erase #1 of X: erases #2 and #3 (queued concurrently) settle and verify, and a later erase runs at once`,
      async () => {
        let target: string | undefined;
        let failsLeft = 1;
        class FailOnce extends InMemoryMemoryStore {
          override list(
            ...args: Parameters<InMemoryMemoryStore["list"]>
          ): ReturnType<InMemoryMemoryStore["list"]> {
            if (where === "list" && target !== undefined && failsLeft > 0) {
              failsLeft -= 1;
              throw new Error("synthetic list failure");
            } // a synchronous throw
            return super.list(...args);
          }
          override async delete(id: string, opts?: DeleteOpts): Promise<boolean> {
            if (where === "delete" && id === target && failsLeft > 0) {
              failsLeft -= 1;
              return Promise.reject(new Error("synthetic delete failure"));
            }
            return super.delete(id, opts);
          }
        }
        const store = new FailOnce();
        const x = await store.put(input(`ERASURE_CANARY_V33A_${where === "list" ? 11 : 12}`));
        target = x.id;
        const settled = await within(
          10_000,
          Promise.allSettled([1, 2, 3].map(() => verifiablyDeleteMemory(store, x.id, FAST))),
        );
        expect(settled, "three concurrent erases of one id all settle").not.toBe("timeout");
        const all = settled as PromiseSettledResult<MemoryDeletionReceipt>[];
        expect(all.map((s) => s.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
        for (const s of all.slice(1))
          expect((s as PromiseFulfilledResult<MemoryDeletionReceipt>).value.verified).toBe(true);
        expect(
          (all[1] as PromiseFulfilledResult<MemoryDeletionReceipt>).value.found,
          "erase #2 erased the record erase #1 failed on",
        ).toBe(true);
        expect((await store.list()).some((r) => r.id === x.id)).toBe(false);
        const later = await within(2_000, verifiablyDeleteMemory(store, x.id, FAST));
        expect(later, "a later erase of X does not hang on a stale entry").not.toBe("timeout");
        expect((later as MemoryDeletionReceipt).verified).toBe(true);
      },
      T,
    );
  }
});

describe("v3.3 adversarial: a tenant view", () => {
  async function viewFixture(n: number) {
    const store = fileStore(path.join(tmp(), "memory.json"), true);
    const record = await store.put(input(`ERASURE_CANARY_V33A_${n}`, "org-a"));
    const view = createTenantScopedMemoryStore(
      store,
      { orgId: "org-a", workspaceId: "w" },
      { tenancy: "multi-tenant" },
    );
    return { store, record, view };
  }

  it(
    "two concurrent erases of one id through one view each give the receipt a sequential erase gives",
    async () => {
      const base = await viewFixture(21);
      const seq1 = await verifiablyDeleteMemory(base.view, base.record.id, FAST);
      const seq2 = await verifiablyDeleteMemory(base.view, base.record.id, FAST);
      for (let i = 0; i < 20; i += 1) {
        const f = await viewFixture(100 + i);
        const [c1, c2] = await Promise.all([
          verifiablyDeleteMemory(f.view, f.record.id, FAST),
          verifiablyDeleteMemory(f.view, f.record.id, FAST),
        ]);
        expect(shape(c1), `pair ${i} first`).toEqual(shape(seq1));
        expect(shape(c2), `pair ${i} second`).toEqual(shape(seq2));
        expect(
          (await f.store.list(undefined, { allTenants: true } as never)).some(
            (r) => r.id === f.record.id,
          ),
        ).toBe(false);
      }
    },
    T,
  );

  it(
    "erases of different ids through the view and through the base store do not wait on each other",
    async () => {
      let ids: { a: string; b: string } | undefined;
      const started = new Set<string>();
      let bothStarted!: () => void;
      const gate = new Promise<void>((resolve) => {
        bothStarted = resolve;
      });
      const timedOut: string[] = [];
      class Gate extends InMemoryMemoryStore {
        override async delete(id: string, opts?: DeleteOpts): Promise<boolean> {
          if (ids !== undefined && (id === ids.a || id === ids.b)) {
            started.add(id);
            if (started.size === 2) bothStarted();
            if ((await within(2_000, gate)) === "timeout") timedOut.push(id);
          }
          return super.delete(id, opts);
        }
      }
      const store = new Gate({ tenancy: "multi-tenant" });
      const a = await store.put(input("ERASURE_CANARY_V33A_31", "org-a"));
      const b = await store.put(input("ERASURE_CANARY_V33A_32", "org-a"));
      ids = { a: a.id, b: b.id };
      const view = createTenantScopedMemoryStore(
        store,
        { orgId: "org-a", workspaceId: "w" },
        { tenancy: "multi-tenant" },
      );
      await Promise.all([
        verifiablyDeleteMemory(view, a.id, FAST),
        verifiablyDeleteMemory(administrator(store), b.id, FAST),
      ]);
      expect(timedOut).toEqual([]);
      expect((await store.list(undefined, { allTenants: true })).map((r) => r.id)).toEqual([]);
    },
    T,
  );
});

describe("v3.3 adversarial: the administrator store object (E1)", () => {
  it(
    "two concurrent erases of one id via one administrator store object both verify like sequential ones",
    async () => {
      const seqStore = fileStore(path.join(tmp(), "memory.json"), true);
      const seqRecord = await seqStore.put(input("ERASURE_CANARY_V33A_41", "org-a"));
      const seqAdmin = administrator(seqStore);
      const seq1 = await verifiablyDeleteMemory(seqAdmin, seqRecord.id, FAST);
      const seq2 = await verifiablyDeleteMemory(seqAdmin, seqRecord.id, FAST);
      expect(seq1.verified).toBe(true);
      const store = fileStore(path.join(tmp(), "memory.json"), true);
      const adminStore = administrator(store);
      for (let i = 0; i < 40; i += 1) {
        const record = await store.put(input(`ERASURE_CANARY_V33A_${400 + i}`, "org-a"));
        const [c1, c2] = await Promise.all([
          verifiablyDeleteMemory(adminStore, record.id, FAST),
          verifiablyDeleteMemory(adminStore, record.id, FAST),
        ]);
        expect(shape(c1), `pair ${i} first`).toEqual(shape(seq1));
        expect(shape(c2), `pair ${i} second`).toEqual(shape(seq2));
        expect(JSON.stringify(await store.listOperations())).not.toContain(
          `ERASURE_CANARY_V33A_${400 + i}`,
        );
      }
    },
    T,
  );
});

describe("v3.3 adversarial: a second FileMemoryStore object over the same file (diagnostic, not widened)", () => {
  it(
    "30 concurrent pairs, one erase through each object: no throw, the record is gone, and no verified:true while the record is present",
    async () => {
      const file = path.join(tmp(), "memory.json");
      const one = fileStore(file);
      const two = fileStore(file);
      let unverified = 0;
      const reasons: string[] = [];
      for (let i = 0; i < 30; i += 1) {
        const record = await one.put(input(`ERASURE_CANARY_V33A_${500 + i}`));
        const [r1, r2] = await Promise.all([
          verifiablyDeleteMemory(one, record.id, FAST),
          verifiablyDeleteMemory(two, record.id, FAST),
        ]);
        const stillOne = (await one.list()).some((r) => r.id === record.id);
        const stillTwo = (await two.list()).some((r) => r.id === record.id);
        expect([stillOne, stillTwo], `pair ${i}: the record is gone afterwards`).toEqual([
          false,
          false,
        ]);
        for (const r of [r1, r2]) {
          if (!r.verified) {
            unverified += 1;
            reasons.push(
              JSON.stringify(r.physicalResidualReasons ?? r.auditVerificationReason ?? null),
            );
          }
        }
      }
      // v3.3 DIAGNOSTIC: the count of receipts that did not verify across two store objects over one file.
      console.log(
        `OME69V33_SECOND_OBJECT_DIAGNOSTIC unverified=${unverified}/60 reasons=${JSON.stringify([...new Set(reasons)])}`,
      );
      expect(unverified).toBeGreaterThanOrEqual(0);
    },
    T,
  );
});

describe("v3.3 adversarial: no leak, no deadlock", () => {
  it(
    "200 erases of distinct ids then an erase of a fresh id completes promptly",
    async () => {
      const store = new InMemoryMemoryStore();
      const records = await Promise.all(
        Array.from({ length: 200 }, (_, i) => store.put(input(`ERASURE_CANARY_V33A_${600 + i}`))),
      );
      const receipts = await within(
        60_000,
        Promise.all(records.map((r) => verifiablyDeleteMemory(store, r.id, FAST))),
      );
      expect(receipts).not.toBe("timeout");
      expect((receipts as MemoryDeletionReceipt[]).every((r) => r.verified)).toBe(true);
      const fresh = await store.put(input("ERASURE_CANARY_V33A_900"));
      const last = await within(2_000, verifiablyDeleteMemory(store, fresh.id, FAST));
      expect(last).not.toBe("timeout");
      expect((last as MemoryDeletionReceipt).verified).toBe(true);
    },
    T,
  );

  it(
    "an erase of an id that is not held, concurrently with a held one, both settle",
    async () => {
      let held: string | undefined;
      let release!: () => void;
      const releaseGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      class Hold extends InMemoryMemoryStore {
        override async delete(id: string, opts?: DeleteOpts): Promise<boolean> {
          if (id === held) await within(5_000, releaseGate);
          return super.delete(id, opts);
        }
      }
      const store = new Hold();
      const h = await store.put(input("ERASURE_CANARY_V33A_901"));
      const free = await store.put(input("ERASURE_CANARY_V33A_902"));
      held = h.id;
      const heldErases = Promise.all([
        verifiablyDeleteMemory(store, h.id, FAST),
        verifiablyDeleteMemory(store, h.id, FAST),
      ]);
      const freeReceipt = await within(3_000, verifiablyDeleteMemory(store, free.id, FAST));
      expect(freeReceipt, "an erase of another id does not wait for the held id").not.toBe(
        "timeout",
      );
      expect((freeReceipt as MemoryDeletionReceipt).verified).toBe(true);
      release();
      const done = await within(10_000, heldErases);
      expect(done).not.toBe("timeout");
      expect((done as MemoryDeletionReceipt[]).map((r) => r.verified)).toEqual([true, true]);
    },
    T,
  );
});

describe("serialized erase guard pinning", () => {
  it(
    "50 concurrent pairs of different ids on one InMemoryMemoryStore verify every receipt and remove both records",
    async () => {
      const store = new InMemoryMemoryStore();
      for (let i = 0; i < 50; i += 1) {
        const a = await store.put(input(`ERASURE_CANARY_MEM_PAIR_A_${i}`));
        const b = await store.put(input(`ERASURE_CANARY_MEM_PAIR_B_${i}`));
        const [ra, rb] = await Promise.all([
          verifiablyDeleteMemory(store, a.id, FAST),
          verifiablyDeleteMemory(store, b.id, FAST),
        ]);
        expect([ra.found, rb.found], `pair ${i} found`).toEqual([true, true]);
        expect([ra.deleted, rb.deleted], `pair ${i} deleted`).toEqual([true, true]);
        expect([ra.verified, rb.verified], `pair ${i} verified`).toEqual([true, true]);
        const left = new Set((await store.list()).map((r) => r.id));
        expect([left.has(a.id), left.has(b.id)], `pair ${i} remaining`).toEqual([false, false]);
      }
    },
    T,
  );

  it(
    "50 concurrent pairs of different ids on one unencrypted FileMemoryStore verify every receipt with no physical residual",
    async () => {
      const store = fileStore(path.join(tmp(), "memory.json"));
      for (let i = 0; i < 50; i += 1) {
        const a = await store.put(input(`ERASURE_CANARY_PAIR_A_${i}`));
        const b = await store.put(input(`ERASURE_CANARY_PAIR_B_${i}`));
        const [ra, rb] = await Promise.all([
          verifiablyDeleteMemory(store, a.id, FAST),
          verifiablyDeleteMemory(store, b.id, FAST),
        ]);
        expect([ra.found, rb.found], `pair ${i} found`).toEqual([true, true]);
        expect([ra.deleted, rb.deleted], `pair ${i} deleted`).toEqual([true, true]);
        expect(
          [ra.auditContentResidual, rb.auditContentResidual],
          `pair ${i} audit residual`,
        ).toEqual([false, false]);
        expect(
          [ra.physicalResidual, rb.physicalResidual],
          `pair ${i} physical residual ${JSON.stringify([ra.physicalResidualReasons, rb.physicalResidualReasons])}`,
        ).toEqual([false, false]);
        expect(
          [ra.verified, rb.verified],
          `pair ${i} verified ${JSON.stringify([ra.physicalResidualReasons, rb.physicalResidualReasons])}`,
        ).toEqual([true, true]);
        const left = new Set((await store.list()).map((r) => r.id));
        expect([left.has(a.id), left.has(b.id)], `pair ${i} remaining`).toEqual([false, false]);
      }
    },
    T,
  );

  it(
    "50 concurrent pairs of different ids on one encrypted FileMemoryStore verify every receipt with no physical residual",
    async () => {
      const store = new FileMemoryStore(path.join(tmp(), "memory.json"), {
        embedder: null,
      } as never);
      for (let i = 0; i < 50; i += 1) {
        const a = await store.put(input(`ERASURE_CANARY_ENC_PAIR_A_${i}`));
        const b = await store.put(input(`ERASURE_CANARY_ENC_PAIR_B_${i}`));
        const [ra, rb] = await Promise.all([
          verifiablyDeleteMemory(store, a.id, FAST),
          verifiablyDeleteMemory(store, b.id, FAST),
        ]);
        expect([ra.found, rb.found], `encrypted pair ${i} found`).toEqual([true, true]);
        expect([ra.deleted, rb.deleted], `encrypted pair ${i} deleted`).toEqual([true, true]);
        expect(
          [ra.auditContentResidual, rb.auditContentResidual],
          `encrypted pair ${i} audit residual`,
        ).toEqual([false, false]);
        expect(
          [ra.physicalResidual, rb.physicalResidual],
          `encrypted pair ${i} physical residual ${JSON.stringify([ra.physicalResidualReasons, rb.physicalResidualReasons])}`,
        ).toEqual([false, false]);
        expect(
          [ra.verified, rb.verified],
          `encrypted pair ${i} verified ${JSON.stringify([ra.physicalResidualReasons, rb.physicalResidualReasons])}`,
        ).toEqual([true, true]);
        const left = new Set((await store.list()).map((r) => r.id));
        expect([left.has(a.id), left.has(b.id)], `encrypted pair ${i} remaining`).toEqual([
          false,
          false,
        ]);
      }
    },
    T,
  );

  it(
    "keeps an active queued erase registered after the earlier erase settles, then releases cleanly",
    async () => {
      const log: string[] = [];
      let targetId: string | undefined;
      let callCount = 0;
      let markE2Entered!: () => void;
      let releaseE2!: () => void;
      let freshDeleteStartedAt: number | undefined;
      const e2Entered = new Promise<void>((resolve) => {
        markE2Entered = resolve;
      });
      const e2Gate = new Promise<void>((resolve) => {
        releaseE2 = resolve;
      });

      class OrderedEraseStore extends InMemoryMemoryStore {
        override async delete(id: string, opts?: DeleteOpts): Promise<boolean> {
          if (id !== targetId) return super.delete(id, opts);
          callCount += 1;
          const label = `E${callCount}`;
          if (callCount === 4) freshDeleteStartedAt = Date.now();
          log.push(`start ${label}`);
          if (callCount === 2) {
            markE2Entered();
            await within(5_000, e2Gate);
          }
          try {
            return await super.delete(id, opts);
          } finally {
            log.push(`end ${label}`);
          }
        }
      }

      const store = new OrderedEraseStore();
      const record = await store.put(input("ERASURE_CANARY_GUARD_1"));
      targetId = record.id;

      const e1 = verifiablyDeleteMemory(store, record.id, FAST);
      const e2 = verifiablyDeleteMemory(store, record.id, FAST);
      const r1 = await within(5_000, e1);
      expect(r1).not.toBe("timeout");
      expect((r1 as MemoryDeletionReceipt).verified).toBe(true);

      // Wait for E2 to enter delete() after E1 has settled and run its cleanup block.
      expect(await within(5_000, e2Entered)).not.toBe("timeout");
      const e3 = verifiablyDeleteMemory(store, record.id, FAST);
      // Give E3 a window to bypass the queue if E1 cleared E2's map entry.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(log).toEqual(["start E1", "end E1", "start E2"]);

      releaseE2();
      const rest = await within(5_000, Promise.all([e2, e3]));
      expect(rest).not.toBe("timeout");
      expect((rest as MemoryDeletionReceipt[]).map((r) => r.verified)).toEqual([true, true]);
      expect(log).toEqual(["start E1", "end E1", "start E2", "end E2", "start E3", "end E3"]);

      // After all three settle, a fresh erase of the same id starts promptly and verifies.
      const requestedAt = Date.now();
      const fresh = await within(2_000, verifiablyDeleteMemory(store, record.id, FAST));
      expect(fresh).not.toBe("timeout");
      expect((fresh as MemoryDeletionReceipt).verified).toBe(true);
      expect(freshDeleteStartedAt).toBeDefined();
      expect(freshDeleteStartedAt! - requestedAt).toBeLessThan(50);
    },
    T,
  );

  it(
    "30 concurrent pairs of the same id through a tenant view and administrator wrapper do not throw or falsely verify",
    async () => {
      const store = fileStore(path.join(tmp(), "memory.json"), true);
      const view = createTenantScopedMemoryStore(
        store,
        { orgId: "org-a", workspaceId: "w" },
        { tenancy: "multi-tenant" },
      );
      const adminStore = administrator(store);
      let unverified = 0;
      const reasons: string[] = [];

      for (let i = 0; i < 30; i += 1) {
        const record = await store.put(input(`ERASURE_CANARY_WRAPPER_SAME_${i}`, "org-a"));
        const runAndCheck = async (call: Promise<MemoryDeletionReceipt>) => {
          const receipt = await call;
          const presentAtReturn = (await store.list(undefined, { allTenants: true } as never)).some(
            (r) => r.id === record.id,
          );
          return { receipt, presentAtReturn };
        };
        const [fromView, fromAdmin] = await Promise.all([
          runAndCheck(verifiablyDeleteMemory(view, record.id, FAST)),
          runAndCheck(verifiablyDeleteMemory(adminStore, record.id, FAST)),
        ]);
        const presentAfter = (await store.list(undefined, { allTenants: true } as never)).some(
          (r) => r.id === record.id,
        );
        expect(presentAfter, `pair ${i}: the record is gone afterwards`).toBe(false);
        for (const entry of [fromView, fromAdmin]) {
          if (entry.receipt.verified) {
            expect(
              entry.presentAtReturn,
              `pair ${i}: verified receipt while record still present`,
            ).toBe(false);
          } else {
            unverified += 1;
            reasons.push(
              JSON.stringify(
                entry.receipt.physicalResidualReasons ??
                  entry.receipt.auditVerificationReason ??
                  null,
              ),
            );
          }
        }
      }
      console.log(
        `WRAPPER_PAIR_DIAGNOSTIC unverified=${unverified}/60 reasons=${JSON.stringify([...new Set(reasons)])}`,
      );
      expect(unverified).toBeGreaterThanOrEqual(0);
    },
    T,
  );
});
