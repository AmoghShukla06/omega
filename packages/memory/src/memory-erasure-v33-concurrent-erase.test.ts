/**
 * v3.3 (RED agent): concurrent erases on one store object.
 * Pins: (a) two CONCURRENT verifiablyDeleteMemory calls for the same id on one FileMemoryStore / InMemoryMemoryStore both return verified:true,
 * 50 pairs per store kind, and afterwards the record is not listed, no tombstone for it is left, and its canary is absent from the op log (and,
 * for the file store, from the store file bytes); (b) erases of DIFFERENT ids on one store do not wait on each other (both deletes start before
 * either ends); (c) an erase that throws releases the per-id chain: the next erase of that id runs, verifies, and a later one runs at once.
 * The fail-closed verify stays as it is: these tests expect verified:true only where nothing is in flight for that id.
 * Evidence class: deterministic fixtures through the public entry point verifiablyDeleteMemory (no model, no network).
 * Synthetic fixtures; canaries ERASURE_CANARY_V33_<n>.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-ome69v33-concurrent-"));
  dirs.push(dir);
  return dir;
};
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const T = { timeout: 120_000 };
const PAIRS = 50;
/** The file store's race shows on roughly one pair in twenty at de1b3cb4 (the read-log residual check sees the other erase's scrub in flight),
 * so it runs 150 pairs: with 50 a run can pass by chance. The in-memory store has no file residual check and keeps 50 as a guard. */
const FILE_PAIRS = 150;

type AnyStore = InMemoryMemoryStore | FileMemoryStore;
const putCanary = (store: AnyStore, canary: string) =>
  store.put({
    scope: "workspace",
    workspaceId: "w",
    kind: "semantic",
    content: `Ana waters the ferns ${canary}`,
    tags: [],
    importance: 0.5,
    metadata: { omegaRetentionClass: "operational" },
  } as Parameters<AnyStore["put"]>[0]);

/** Every file under `dir`, concatenated (the store document and any sidecar the store keeps next to it). */
function dirBytes(dir: string): string {
  let text = "";
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    text += stat.isDirectory() ? dirBytes(full) : readFileSync(full, "latin1");
  }
  return text;
}

async function concurrentPairs(
  store: AnyStore,
  label: string,
  start: number,
  pairs: number,
  storeDir?: string,
): Promise<string[]> {
  const failures: string[] = [];
  for (let i = 0; i < pairs; i += 1) {
    const canary = `ERASURE_CANARY_V33_${start + i}`;
    const record = await putCanary(store, canary);
    const [first, second] = await Promise.all([
      verifiablyDeleteMemory(store, record.id, FAST),
      verifiablyDeleteMemory(store, record.id, FAST),
    ]);
    const why: string[] = [];
    if (first.verified !== true)
      why.push(
        `first verified=${String(first.verified)} reasons=${JSON.stringify(first.physicalResidualReasons ?? [])} audit=${String(first.auditContentResidual)}`,
      );
    if (second.verified !== true)
      why.push(
        `second verified=${String(second.verified)} reasons=${JSON.stringify(second.physicalResidualReasons ?? [])} audit=${String(second.auditContentResidual)}`,
      );
    if ((await store.list()).some((r) => r.id === record.id)) why.push("record still listed");
    if ("listTombstones" in store && typeof store.listTombstones === "function") {
      const tombs = await store.listTombstones({ allTenants: true } as unknown as Parameters<
        FileMemoryStore["listTombstones"]
      >[0]);
      if ((tombs as Array<{ id: string }>).some((t) => t.id === record.id))
        why.push("tombstone left");
    }
    if (JSON.stringify(await store.listOperations()).includes(canary)) why.push("canary in op log");
    if (storeDir !== undefined && existsSync(storeDir) && dirBytes(storeDir).includes(canary))
      why.push("canary in store file bytes");
    if (why.length > 0) failures.push(`${label} pair ${i} (${canary}): ${why.join("; ")}`);
  }
  return failures;
}

describe("v3.3 concurrent erases of one id on one store", () => {
  it(
    `FileMemoryStore: ${FILE_PAIRS} concurrent erase pairs of one id each verify, and leave no record, tombstone or canary`,
    async () => {
      const dir = tmp();
      const store = new FileMemoryStore(path.join(dir, "memory.json"), {
        embedder: null,
        encryption: false,
      } as unknown as ConstructorParameters<typeof FileMemoryStore>[1]);
      const failures = await concurrentPairs(store, "file", 1, FILE_PAIRS, dir);
      expect(
        failures.length,
        `failed pairs ${failures.length}/${FILE_PAIRS}:\n${failures.join("\n")}`,
      ).toBe(0);
    },
    T,
  );

  it(
    `InMemoryMemoryStore: ${PAIRS} concurrent erase pairs of one id each verify, and leave no record, tombstone or canary`,
    async () => {
      const store = new InMemoryMemoryStore();
      const failures = await concurrentPairs(store, "in-memory", 1001, PAIRS);
      expect(
        failures.length,
        `failed pairs ${failures.length}/${PAIRS}:\n${failures.join("\n")}`,
      ).toBe(0);
    },
    T,
  );
});

describe("v3.3 the per-id serialization does not widen", () => {
  it(
    "erases of two different ids on one store run concurrently (each delete starts before either ends) and both verify",
    async () => {
      const log: string[] = [];
      let resolveBStarted!: () => void;
      const bStarted = new Promise<void>((resolve) => {
        resolveBStarted = resolve;
      });
      let ids: { a: string; b: string } | undefined;
      class InterleaveStore extends InMemoryMemoryStore {
        override async delete(
          id: string,
          opts?: Parameters<InMemoryMemoryStore["delete"]>[1],
        ): Promise<boolean> {
          if (ids === undefined || (id !== ids.a && id !== ids.b)) return super.delete(id, opts);
          const who = id === ids.a ? "A" : "B";
          log.push(`start ${who}`);
          if (who === "B") resolveBStarted();
          if (who === "A") {
            const waited = await Promise.race([
              bStarted.then(() => true),
              new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
            ]);
            if (!waited) log.push("A timed out waiting for B to start");
          }
          try {
            return await super.delete(id, opts);
          } finally {
            log.push(`end ${who}`);
          }
        }
      }
      const store = new InterleaveStore();
      const a = await putCanary(store, "ERASURE_CANARY_V33_201");
      const b = await putCanary(store, "ERASURE_CANARY_V33_202");
      ids = { a: a.id, b: b.id };
      const [ra, rb] = await Promise.all([
        verifiablyDeleteMemory(store, a.id, FAST),
        verifiablyDeleteMemory(store, b.id, FAST),
      ]);
      expect(log, "A's delete did not wait 2s for B's delete to start").not.toContain(
        "A timed out waiting for B to start",
      );
      const firstEnd = log.findIndex((entry) => entry.startsWith("end "));
      expect(log.indexOf("start A"), `log ${JSON.stringify(log)}`).toBeGreaterThanOrEqual(0);
      expect(log.indexOf("start B"), `log ${JSON.stringify(log)}`).toBeGreaterThanOrEqual(0);
      expect(
        log.indexOf("start A") < firstEnd && log.indexOf("start B") < firstEnd,
        `both deletes start before either ends: ${JSON.stringify(log)}`,
      ).toBe(true);
      expect([ra.verified, rb.verified]).toEqual([true, true]);
      const listed = (await store.list()).map((r) => r.id);
      expect(listed).not.toContain(a.id);
      expect(listed).not.toContain(b.id);
    },
    T,
  );

  it(
    "erases of one id on two different store objects do not wait on each other",
    async () => {
      let resolveSecondStarted!: () => void;
      const secondStarted = new Promise<void>((resolve) => {
        resolveSecondStarted = resolve;
      });
      const timedOut: string[] = [];
      class FirstStore extends InMemoryMemoryStore {
        override async delete(
          id: string,
          opts?: Parameters<InMemoryMemoryStore["delete"]>[1],
        ): Promise<boolean> {
          const ok = await Promise.race([
            secondStarted.then(() => true),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
          ]);
          if (!ok) timedOut.push(id);
          return super.delete(id, opts);
        }
      }
      class SecondStore extends InMemoryMemoryStore {
        override async delete(
          id: string,
          opts?: Parameters<InMemoryMemoryStore["delete"]>[1],
        ): Promise<boolean> {
          resolveSecondStarted();
          return super.delete(id, opts);
        }
      }
      const one = new FirstStore(),
        two = new SecondStore();
      const r1 = await putCanary(one, "ERASURE_CANARY_V33_211");
      const r2 = await putCanary(two, "ERASURE_CANARY_V33_212");
      const [x, y] = await Promise.all([
        verifiablyDeleteMemory(one, r1.id, FAST),
        verifiablyDeleteMemory(two, r2.id, FAST),
      ]);
      expect(
        timedOut,
        "the first store's delete waited 2s and the second store's delete did not start",
      ).toEqual([]);
      expect([x.verified, y.verified]).toEqual([true, true]);
    },
    T,
  );
});

describe("v3.3 a thrown erase releases the per-id chain", () => {
  it(
    "erase #1 of X throws, erase #2 of X (launched concurrently) completes and verifies, and a later erase #3 of X runs at once",
    async () => {
      let target: string | undefined;
      let throwsLeft = 1;
      class ThrowOnceStore extends InMemoryMemoryStore {
        override async delete(
          id: string,
          opts?: Parameters<InMemoryMemoryStore["delete"]>[1],
        ): Promise<boolean> {
          if (id === target && throwsLeft > 0) {
            throwsLeft -= 1;
            throw new Error("synthetic delete failure ERASURE_CANARY_V33_221");
          }
          return super.delete(id, opts);
        }
      }
      const store = new ThrowOnceStore();
      const x = await putCanary(store, "ERASURE_CANARY_V33_222");
      target = x.id;
      const settled = await Promise.allSettled([
        verifiablyDeleteMemory(store, x.id, FAST),
        verifiablyDeleteMemory(store, x.id, FAST),
      ]);
      expect(settled[0]!.status, "erase #1 rejects with the synthetic failure").toBe("rejected");
      expect(settled[1]!.status, "erase #2 is not poisoned by erase #1's failure").toBe(
        "fulfilled",
      );
      const second = (
        settled[1] as PromiseFulfilledResult<Awaited<ReturnType<typeof verifiablyDeleteMemory>>>
      ).value;
      expect(second.verified).toBe(true);
      expect((await store.list()).some((r) => r.id === x.id)).toBe(false);
      expect(JSON.stringify(await store.listOperations())).not.toContain("ERASURE_CANARY_V33_222");
      const third = await Promise.race([
        verifiablyDeleteMemory(store, x.id, FAST).then((receipt) => ({ receipt })),
        new Promise<{ receipt: undefined }>((resolve) =>
          setTimeout(() => resolve({ receipt: undefined }), 2_000),
        ),
      ]);
      expect(
        third.receipt,
        "a later erase of X does not hang on a stale chain entry",
      ).toBeDefined();
      expect(third.receipt!.verified).toBe(true);
    },
    T,
  );
});
