/**
 * v3.2 (RED), item L2: in a store CONFIGURED multi-tenant, a live record in the caller's own scope by ids (same owner, same scope kind,
 * organization UNKNOWN) whose tags hold the erased text or the erased id is COUNTED (fi-security ruling A): the receipt reads verified:false
 * with a value-free reason, and the erase writes nothing (the peer record and its op-log entries stay byte-identical). v3.1 made the tag
 * check use the shared placement predicate, whose empty-org rule gives "not placed", so the tag copy is not counted there (verified:true).
 * Fixture: records written org-less through a single-org handle, then the same records read through a handle of tenancy "multi-tenant"
 * (the v31 tag-predicate fixture); the erase is E1 verifiablyDeleteMemory(administrator(store), id). E2 touches no tags and returns no receipt.
 * (l2-tag) RED: org-less peer, text and id shapes, E1. (l2-reason) the reason names no record, tenant or count.
 * Positive controls (pass at the start head 77c016e0 and at the v3.2 head): (l2-pc-other-org) a live peer of a KNOWN DIFFERENT org is not
 * counted; (l2-pc-same-org) a same-org peer is counted; (l2-pc-other-owner) a peer of another owner is not in the caller's own scope and is
 * not counted; (l2-pc-clean) an org-less peer whose tags hold neither the text nor the id does not count.
 * In-memory, file (keyed), file (`encryption: false`). Synthetic fixtures; canaries OME69V32_L2_*; no network.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryConnector,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const TEXT = "Ana keeps her passport in the blue drawer OME69V32_L2_TEXT";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type Kind = "memory" | "file-keyed" | "file-plain";
const KINDS: readonly Kind[] = ["memory", "file-keyed", "file-plain"];
type Tenancy = "single-org" | "multi-tenant";

/** The platform administrator: lists and deletes across tenants. */
function administrator(store: MemoryConnector): MemoryStore {
  return new Proxy(store as MemoryStore, {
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
      const value = Reflect.get(inner, key);
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
}

/** Write `seed` on a handle of `writeAs` tenancy, then hand back a handle of `readAs` tenancy over the same records. */
async function storeWith(
  kind: Kind,
  writeAs: Tenancy,
  readAs: Tenancy,
  seed: (writer: MemoryStore) => Promise<void>,
): Promise<MemoryConnector> {
  const plain = kind === "file-plain" ? { encryption: false as const } : {};
  if (kind === "memory") {
    const writer = new InMemoryMemoryStore({ tenancy: writeAs }) as unknown as MemoryConnector;
    await seed(writer as unknown as MemoryStore);
    if (readAs === writeAs) return writer;
    const store = new InMemoryMemoryStore({ tenancy: readAs }) as unknown as MemoryConnector & {
      importPortableState(state: unknown): Promise<unknown>;
    };
    const w = writer as unknown as {
      list(s?: unknown, o?: unknown): Promise<MemoryRecord[]>;
      listLinks(): Promise<unknown[]>;
      listOperations(): Promise<unknown[]>;
    };
    await store.importPortableState({
      records: await w.list(undefined, { allTenants: true }),
      blocks: [],
      links: await w.listLinks(),
      operations: await w.listOperations(),
    });
    return store;
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-l2-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  await seed(new FileMemoryStore(file, { ...plain, tenancy: writeAs }) as unknown as MemoryStore);
  return new FileMemoryStore(file, { ...plain, tenancy: readAs }) as unknown as MemoryConnector;
}

const shapes = {
  text: (ana: MemoryRecord) => [`quote: ${ana.content as string}`],
  id: (ana: MemoryRecord) => [`see ${ana.id}`],
} as const;
const jsonOf = async (store: MemoryConnector, id: string): Promise<string> =>
  JSON.stringify(
    (
      await store.list(undefined, { allTenants: true } as unknown as Parameters<
        MemoryStore["list"]
      >[1])
    ).filter((record) => record.id === id),
  );
const entriesOf = async (store: MemoryConnector, id: string): Promise<string> =>
  JSON.stringify(
    (await store.listOperations()).filter((op: MemoryOperation) => op.memoryId === id),
  );

describe("v3.2 L2: an org-less tag copy in the caller's own scope by ids is counted in a multi-tenant store", () => {
  for (const kind of KINDS) {
    for (const [shape, tagsOf] of Object.entries(shapes)) {
      it(`(l2-tag) ${kind} ${shape}, E1 verifiablyDeleteMemory: in a store configured multi-tenant, a live org-less same-owner same-scope record whose tag holds the erased ${shape} reads verified:false and is not written`, async () => {
        let ana: MemoryRecord | undefined, peer: MemoryRecord | undefined;
        const store = await storeWith(kind, "single-org", "multi-tenant", async (writer) => {
          ana = await writer.put({
            ownerId: "owner-a",
            scope: "user",
            content: TEXT,
            tags: [],
            importance: 0.5,
          } as unknown as Parameters<MemoryStore["put"]>[0]);
          peer = await writer.put({
            ownerId: "owner-a",
            scope: "user",
            content: "Bo's note",
            tags: tagsOf(ana),
            importance: 0.5,
          } as unknown as Parameters<MemoryStore["put"]>[0]);
        });
        const all = await store.list(undefined, { allTenants: true } as unknown as Parameters<
          MemoryStore["list"]
        >[1]);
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
            "the erase wrote the peer's op-log entries",
          )
          .toBe(true);
        expect
          .soft(receipt.verified, "an org-less tag copy in the caller's own scope was not counted")
          .toBe(false);
      });
    }

    it(`(l2-reason) ${kind}, E1 verifiablyDeleteMemory: the reason of an org-less tag copy names no record, tenant or count`, async () => {
      let ana: MemoryRecord | undefined,
        peers: MemoryRecord[] = [];
      const store = await storeWith(kind, "single-org", "multi-tenant", async (writer) => {
        ana = await writer.put({
          ownerId: "owner-a",
          scope: "user",
          content: TEXT,
          tags: [],
          importance: 0.5,
        } as unknown as Parameters<MemoryStore["put"]>[0]);
        for (const n of [1, 2])
          peers.push(
            await writer.put({
              ownerId: "owner-a",
              scope: "user",
              content: `Peer ${n}`,
              tags: shapes.id(ana),
              importance: 0.5,
            } as unknown as Parameters<MemoryStore["put"]>[0]),
          );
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
    });

    for (const [shape, tagsOf] of Object.entries(shapes)) {
      it(`(l2-pc-other-org) ${kind} ${shape}, E1: a live peer of a KNOWN DIFFERENT org (org-b peer, org-a erased) is not counted`, async () => {
        let ana: MemoryRecord | undefined;
        const store = await storeWith(kind, "multi-tenant", "multi-tenant", async (writer) => {
          ana = await writer.put({
            orgId: "org-a",
            ownerId: "owner-a",
            scope: "user",
            content: TEXT,
            tags: [],
            importance: 0.5,
          } as unknown as Parameters<MemoryStore["put"]>[0]);
          await writer.put({
            orgId: "org-b",
            ownerId: "owner-a",
            scope: "user",
            content: "Bo's note",
            tags: tagsOf(ana),
            importance: 0.5,
          } as unknown as Parameters<MemoryStore["put"]>[0]);
        });
        const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
        expect(
          String(receipt.auditVerificationReason ?? ""),
          "a known different org's tag was counted",
        ).toBe("");
        expect(receipt.verified, "a known different org's tag kept the erase unverified").toBe(
          true,
        );
      });

      it(`(l2-pc-same-org) ${kind} ${shape}, E1: a live same-org (org-a) same-scope peer whose tag holds the erased ${shape} is counted`, async () => {
        let ana: MemoryRecord | undefined;
        const store = await storeWith(kind, "multi-tenant", "multi-tenant", async (writer) => {
          ana = await writer.put({
            orgId: "org-a",
            ownerId: "owner-a",
            scope: "user",
            content: TEXT,
            tags: [],
            importance: 0.5,
          } as unknown as Parameters<MemoryStore["put"]>[0]);
          await writer.put({
            orgId: "org-a",
            ownerId: "owner-a",
            scope: "user",
            content: "Bo's note",
            tags: tagsOf(ana),
            importance: 0.5,
          } as unknown as Parameters<MemoryStore["put"]>[0]);
        });
        const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
        expect(receipt.verified, "a same-org tag copy was not counted").toBe(false);
      });

      it(`(l2-pc-other-owner) ${kind} ${shape}, E1: an org-less peer of ANOTHER owner is not in the caller's own scope and is not counted`, async () => {
        let ana: MemoryRecord | undefined;
        const store = await storeWith(kind, "single-org", "multi-tenant", async (writer) => {
          ana = await writer.put({
            ownerId: "owner-a",
            scope: "user",
            content: TEXT,
            tags: [],
            importance: 0.5,
          } as unknown as Parameters<MemoryStore["put"]>[0]);
          await writer.put({
            ownerId: "owner-b",
            scope: "user",
            content: "Bo's note",
            tags: tagsOf(ana),
            importance: 0.5,
          } as unknown as Parameters<MemoryStore["put"]>[0]);
        });
        const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
        expect(
          String(receipt.auditVerificationReason ?? ""),
          "another owner's tag was counted",
        ).toBe("");
        expect(receipt.verified, "another owner's tag kept the erase unverified").toBe(true);
      });
    }

    it(`(l2-pc-clean) ${kind}, E1: an org-less same-scope peer whose tags hold neither the erased text nor the id does not count`, async () => {
      let ana: MemoryRecord | undefined;
      const store = await storeWith(kind, "single-org", "multi-tenant", async (writer) => {
        ana = await writer.put({
          ownerId: "owner-a",
          scope: "user",
          content: TEXT,
          tags: [],
          importance: 0.5,
        } as unknown as Parameters<MemoryStore["put"]>[0]);
        await writer.put({
          ownerId: "owner-a",
          scope: "user",
          content: "Bo's note",
          tags: ["project", "weekly"],
          importance: 0.5,
        } as unknown as Parameters<MemoryStore["put"]>[0]);
      });
      const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
      expect(receipt, "an unrelated tag kept the erase unverified").toMatchObject({
        found: true,
        deleted: true,
        verified: true,
      });
    });
  }
});
