import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  verifiablyDeleteMemory,
  type MemoryOperation,
  type MemoryRecord,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.2 (RED) on SQLite, item L2: in a store CONFIGURED multi-tenant, a live record in the caller's own scope by ids (same owner, same
// scope kind, organization UNKNOWN) whose tags hold the erased text or the erased id is COUNTED (fi-security ruling A): E1 reads verified:false
// with a value-free reason, and nothing is written (the peer's record and operation rows stay byte-identical). v3.1 gives verified:true there.
// Fixture: records written org-less through a single-org handle, which is closed, then read through a handle of tenancy "multi-tenant" (the
// v31 single-org case d fixture). Cases as in packages/memory/src/memory-erasure-v32-l2-tag.test.ts: (l2-tag) RED, (l2-reason) RED,
// positive controls (l2-pc-other-org), (l2-pc-same-org), (l2-pc-other-owner), (l2-pc-clean) that pass at the start head 77c016e0 and at the
// v3.2 head. Synthetic fixtures; canaries OME69V32_L2_*; no network.

const TEXT = "Ana keeps her passport in the blue drawer OME69V32_L2_TEXT";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const T = { timeout: 60_000 };
type Tenancy = "single-org" | "multi-tenant";
type RecordInput = Parameters<MemoryStore["put"]>[0];

const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed by the test */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Seeds through a handle of `writeAs` tenancy, closes it, and returns a handle of `readAs` tenancy over the same database. */
async function storeWith(
  writeAs: Tenancy,
  readAs: Tenancy,
  seed: (writer: MemoryStore) => Promise<void>,
): Promise<SqliteMemoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v32-l2-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const writer = await SqliteMemoryStore.open(path, { tenancy: writeAs });
  stores.push(writer);
  await seed(writer as unknown as MemoryStore);
  writer.close();
  const reader = await SqliteMemoryStore.open(path, { tenancy: readAs });
  stores.push(reader);
  return reader;
}

function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, {
            ...opts,
            allTenants: true,
            actor: { userId: "fixture-administrator" },
          });
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value;
    },
  });
}

const input = (fields: Record<string, unknown>): RecordInput =>
  ({
    ownerId: "owner-a",
    scope: "user",
    content: "Bo's note",
    tags: [],
    importance: 0.5,
    ...fields,
  }) as RecordInput;
const shapes = {
  text: (ana: MemoryRecord) => [`quote: ${ana.content as string}`],
  id: (ana: MemoryRecord) => [`see ${ana.id}`],
} as const;
const jsonOf = async (store: SqliteMemoryStore, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );
const entriesOf = async (store: SqliteMemoryStore, id: string): Promise<string> =>
  JSON.stringify(
    (await store.listOperations()).filter((op: MemoryOperation) => op.memoryId === id),
  );

describe("SqliteMemoryStore: an org-less tag copy in the caller's own scope by ids is counted in a multi-tenant store (v3.2 L2)", () => {
  for (const [shape, tagsOf] of Object.entries(shapes)) {
    it(
      `(l2-tag) sqlite ${shape}, E1 verifiablyDeleteMemory: in a store configured multi-tenant, a live org-less same-owner same-scope record whose tag holds the erased ${shape} reads verified:false and is not written`,
      T,
      async () => {
        let ana: MemoryRecord | undefined, peer: MemoryRecord | undefined;
        const store = await storeWith("single-org", "multi-tenant", async (writer) => {
          ana = await writer.put(input({ content: TEXT }));
          peer = await writer.put(input({ tags: tagsOf(ana) }));
        });
        const all = await store.list(undefined, { allTenants: true });
        expect(
          all.every((record) => record.orgId === undefined),
          "fixture: no record names an orgId",
        ).toBe(true);
        const [peerBefore, entriesBefore] = [
          await jsonOf(store, peer!.id),
          await entriesOf(store, peer!.id),
        ];
        expect(peerBefore, "fixture: the peer's tag holds the erased text or id").toContain(
          shape === "text" ? TEXT : ana!.id,
        );
        const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
        expect(receipt.deleted, "fixture: the record was erased").toBe(true);
        expect
          .soft((await jsonOf(store, peer!.id)) === peerBefore, "the erase wrote the peer record")
          .toBe(true);
        expect
          .soft(
            (await entriesOf(store, peer!.id)) === entriesBefore,
            "the erase wrote the peer's operation rows",
          )
          .toBe(true);
        expect
          .soft(receipt.verified, "an org-less tag copy in the caller's own scope was not counted")
          .toBe(false);
      },
    );
  }

  it(
    "(l2-reason) sqlite, E1 verifiablyDeleteMemory: the reason of an org-less tag copy names no record, tenant or count",
    T,
    async () => {
      let ana: MemoryRecord | undefined;
      const peers: MemoryRecord[] = [];
      const store = await storeWith("single-org", "multi-tenant", async (writer) => {
        ana = await writer.put(input({ content: TEXT }));
        for (const n of [1, 2])
          peers.push(await writer.put(input({ content: `Peer ${n}`, tags: shapes.id(ana) })));
      });
      const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
      expect.soft(receipt.verified, "an org-less tag copy was not counted").toBe(false);
      const reason = receipt.auditVerificationReason;
      expect
        .soft(typeof reason === "string" && reason.length > 0, "the receipt carries no reason")
        .toBe(true);
      for (const needle of [...peers.map((peer) => peer.id), "owner-a", "Peer"])
        expect
          .soft(String(reason ?? "").includes(needle), "the reason names a record, owner or count")
          .toBe(false);
    },
  );

  for (const [shape, tagsOf] of Object.entries(shapes)) {
    it(
      `(l2-pc-other-org) sqlite ${shape}, E1: a live peer of a KNOWN DIFFERENT org (org-b peer, org-a erased) is not counted`,
      T,
      async () => {
        let ana: MemoryRecord | undefined;
        const store = await storeWith("multi-tenant", "multi-tenant", async (writer) => {
          ana = await writer.put(input({ orgId: "org-a", content: TEXT }));
          await writer.put(input({ orgId: "org-b", tags: tagsOf(ana) }));
        });
        const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
        expect(
          String(receipt.auditVerificationReason ?? ""),
          "a known different org's tag was counted",
        ).toBe("");
        expect(receipt.verified, "a known different org's tag kept the erase unverified").toBe(
          true,
        );
      },
    );

    it(
      `(l2-pc-same-org) sqlite ${shape}, E1: a live same-org (org-a) same-scope peer whose tag holds the erased ${shape} is counted`,
      T,
      async () => {
        let ana: MemoryRecord | undefined;
        const store = await storeWith("multi-tenant", "multi-tenant", async (writer) => {
          ana = await writer.put(input({ orgId: "org-a", content: TEXT }));
          await writer.put(input({ orgId: "org-a", tags: tagsOf(ana) }));
        });
        const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
        expect(receipt.verified, "a same-org tag copy was not counted").toBe(false);
      },
    );

    it(
      `(l2-pc-other-owner) sqlite ${shape}, E1: an org-less peer of ANOTHER owner is not in the caller's own scope and is not counted`,
      T,
      async () => {
        let ana: MemoryRecord | undefined;
        const store = await storeWith("single-org", "multi-tenant", async (writer) => {
          ana = await writer.put(input({ content: TEXT }));
          await writer.put(input({ ownerId: "owner-b", tags: tagsOf(ana) }));
        });
        const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
        expect(
          String(receipt.auditVerificationReason ?? ""),
          "another owner's tag was counted",
        ).toBe("");
        expect(receipt.verified, "another owner's tag kept the erase unverified").toBe(true);
      },
    );
  }

  it(
    "(l2-pc-clean) sqlite, E1: an org-less same-scope peer whose tags hold neither the erased text nor the id does not count",
    T,
    async () => {
      let ana: MemoryRecord | undefined;
      const store = await storeWith("single-org", "multi-tenant", async (writer) => {
        ana = await writer.put(input({ content: TEXT }));
        await writer.put(input({ tags: ["project", "weekly"] }));
      });
      const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
      expect(receipt, "an unrelated tag kept the erase unverified").toMatchObject({
        found: true,
        deleted: true,
        verified: true,
      });
    },
  );
});
