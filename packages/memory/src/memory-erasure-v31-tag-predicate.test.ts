/**
 * v3.1 STEER 2 item 1: the tag check (erasureTagCopyHeld) asks the same predicate as the write guard, the verify side and P1-10
 * (erasurePositivelyPlaced). At v3 it treated an empty organization on both records as equal in every store, so in a store CONFIGURED
 * multi-tenant the tag text of a record whose organization is unknown was read and compared in clear and counted against the erase.
 * (tag-mt) multi-tenant store, both records org-less: the other record's tag is not counted (verified: true, no tag reason).
 *          Expected: REL pass (no tag check there), v3 be1c7dd6 FAIL, v3.1 head pass.
 * (tag-mixed) single-org configured, an org-a record present: an org-a record's tag does not count against an org-less erase. Pass at all.
 * (tag-single control) single-org store, no orgId anywhere: the tag copy is counted (verified: false with the tag reason). v3 and head pass.
 * In-memory, file (keyed), file (`encryption: false`). Synthetic fixtures; canaries OME69V31_TAG_*; no network.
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
  type MemoryStore,
} from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const TEXT = "Ana keeps her passport in the blue drawer OME69V31_TAG_TEXT";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const TAG_REASON = "a tag of another record";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type Kind = "memory" | "file-keyed" | "file-plain";
const KINDS: readonly Kind[] = ["memory", "file-keyed", "file-plain"];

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

/** Write `seed` on a single-org handle, then hand back a handle of `tenancy` over the same records. */
async function storeWith(
  kind: Kind,
  tenancy: "single-org" | "multi-tenant",
  seed: (writer: MemoryStore) => Promise<void>,
): Promise<MemoryConnector> {
  const plain = kind === "file-plain" ? { encryption: false as const } : {};
  if (kind === "memory") {
    const writer = new InMemoryMemoryStore() as unknown as MemoryConnector;
    await seed(writer);
    if (tenancy === "single-org") return writer;
    const store = new InMemoryMemoryStore({ tenancy }) as unknown as MemoryConnector & {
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v31-tag-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  await seed(new FileMemoryStore(file, plain) as unknown as MemoryStore);
  return new FileMemoryStore(file, { ...plain, tenancy }) as unknown as MemoryConnector;
}

const shapes = {
  text: (ana: MemoryRecord) => [`quote: ${ana.content as string}`],
  id: (ana: MemoryRecord) => [`see ${ana.id}`],
} as const;

describe("v3.1: the tag check asks the one shared predicate", () => {
  for (const kind of KINDS) {
    for (const [shape, tagsOf] of Object.entries(shapes)) {
      it(`(tag-mt) ${kind} ${shape}: in a store configured multi-tenant, an org-less record's tag in the same scope by ids is counted (v3.2 ruling A)`, async () => {
        let ana: MemoryRecord | undefined;
        const store = await storeWith(kind, "multi-tenant", async (writer) => {
          ana = await writer.put({
            ownerId: "owner-a",
            scope: "user",
            content: TEXT,
            tags: [],
            importance: 0.5,
          } as never);
          await writer.put({
            ownerId: "owner-a",
            scope: "user",
            content: "Bo's note",
            tags: tagsOf(ana),
            importance: 0.5,
          } as never);
        });
        const all = await store.list(undefined, { allTenants: true } as never);
        expect(
          all.every((record) => record.orgId === undefined),
          "fixture: no record names an orgId",
        ).toBe(true);
        const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
        expect(receipt.deleted, "fixture: the record was erased").toBe(true);
        expect(
          String((receipt as { auditVerificationReason?: unknown }).auditVerificationReason ?? ""),
          "an org-less tag in the erased record's scope by ids was not counted (v3.2 ruling A)",
        ).toContain(TAG_REASON);
        expect(
          receipt.verified,
          "an org-less tag in the erased record's scope by ids left the erase verified",
        ).toBe(false);
      });

      it(`(tag-mixed) ${kind} ${shape}: in a single-org-configured store with an org-a record, the org-a record's tag counts against an org-less erase (v3.2 ruling A)`, async () => {
        let ana: MemoryRecord | undefined;
        const store = await storeWith(kind, "single-org", async (writer) => {
          ana = await writer.put({
            ownerId: "owner-a",
            scope: "user",
            content: TEXT,
            tags: [],
            importance: 0.5,
          } as never);
          await writer.put({
            orgId: "org-a",
            ownerId: "owner-a",
            scope: "user",
            content: "Bo's note",
            tags: tagsOf(ana),
            importance: 0.5,
          } as never);
        });
        const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
        expect(
          String((receipt as { auditVerificationReason?: unknown }).auditVerificationReason ?? ""),
          "an org-a tag in the scope of an org-less erased record by ids was not counted (v3.2 ruling A)",
        ).toContain(TAG_REASON);
        expect(receipt.verified).toBe(false);
      });

      it(`(tag-single control) ${kind} ${shape}: in a single-org store with no orgId anywhere, the same-scope tag copy is counted`, async () => {
        let ana: MemoryRecord | undefined;
        const store = await storeWith(kind, "single-org", async (writer) => {
          ana = await writer.put({
            ownerId: "owner-a",
            scope: "user",
            content: TEXT,
            tags: [],
            importance: 0.5,
          } as never);
          await writer.put({
            ownerId: "owner-a",
            scope: "user",
            content: "Bo's note",
            tags: tagsOf(ana),
            importance: 0.5,
          } as never);
        });
        const receipt = await verifiablyDeleteMemory(administrator(store), ana!.id, FAST);
        expect(
          receipt.verified,
          "a same-scope tag copy in a single-org store was not counted",
        ).toBe(false);
        expect(
          String((receipt as { auditVerificationReason?: unknown }).auditVerificationReason ?? ""),
        ).toContain(TAG_REASON);
      });
    }
  }
});
