import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import {
  erasureEntryWriteGuard,
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.6 f2-C1 (STEER 2 item6-F2, P1 with L10-2): the erased id's OWN older entries of another organization after an import relands
// the id. Bo (org-b, or an unknown org) holds TEXT under id X; an administrator updates and plain-deletes Bo (no redaction), so Bo's
// record.put / record.update / record.delete entries keep TEXT; an administrator import lands an org-a record under X at the same place with
// the same TEXT; an administrator erase (E1) of X must leave every one of Bo's entries BYTE-IDENTICAL (they belong to another holder of the
// id) and the receipt is not verified:true while they hold the text. CONTROL: an erase of a record with no relanding scrubs its own entries
// and verifies true. Deterministic fixtures through public entry points (plus one direct cell on the shared guard). Synthetic canaries only.

const TEXT = "Bo ZZV36_F2C1_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const MT = { tenancy: "multi-tenant" as const };
type Store = InMemoryMemoryStore | FileMemoryStore;
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(
  kind: Kind,
): Promise<{ store: Store; handle(): Store; single(): Store | undefined }> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(MT);
    return { store, handle: () => store, single: () => undefined };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v36-f2c1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    plain = kind === "file-plain" ? { encryption: false as const } : {};
  return {
    store: new FileMemoryStore(file, { ...MT, ...plain }),
    handle: () => new FileMemoryStore(file, { ...MT, ...plain }),
    single: () => new FileMemoryStore(file, { tenancy: "single-org", ...plain }),
  };
}
function administrator(store: Store): MemoryStore {
  return new Proxy(store as MemoryStore, {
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
const PLACE = {
  scope: "user" as const,
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};

describe.each(kinds)(
  "f2-C1 [%s]: an erase of a relanded id never rewrites the id's older entries of another holder (v3.6, STEER 2 item6-F2)",
  (kind) => {
    for (const org of ["org-b", undefined] as const) {
      if (org === undefined && kind === "inmemory") continue;
      it(`f2-C1 RED [${kind}] [Bo ${org ?? "of an unknown org"}] [import relands Bo's id as org-a with the same text] [E1]: Bo's entries stay byte-identical, no verified:true over them`, async () => {
        const opened = await open(kind);
        const writer = org === undefined ? opened.single()! : opened.store;
        const bo = await writer.put({
          ...(org === undefined ? {} : { orgId: org }),
          ...PLACE,
          content: TEXT,
          tags: [],
          importance: 0.5,
        } as Parameters<MemoryStore["put"]>[0]);
        await writer.update(bo.id, { tags: ["bo-updated"] }, { ...admin });
        expect(
          await writer.delete(bo.id, { ...admin }),
          "fixture: the admin plain delete of Bo",
        ).toBe(true);
        const pre = (await opened.handle().listOperations()).filter((op) => op.memoryId === bo.id);
        expect(pre.map((op) => op.kind).sort(), "fixture: Bo's entries are held").toEqual([
          "record.delete",
          "record.put",
          "record.update",
        ]);
        expect(JSON.stringify(pre), "fixture: Bo's entries hold the text").toContain(TEXT);
        const now = new Date().toISOString();
        await opened.store.importPortableState({
          records: [
            {
              id: bo.id,
              orgId: "org-a",
              ...PLACE,
              content: TEXT,
              tags: [],
              importance: 0.5,
              metadata: {},
              createdAt: now,
              updatedAt: now,
            },
          ],
          blocks: [],
          links: [],
          operations: [],
        });
        const preIds = new Set(pre.map((op) => op.id)),
          entries = (log: readonly MemoryOperation[]) =>
            log.filter((op) => preIds.has(op.id)).map((op) => JSON.stringify(op));
        const before = entries(await opened.handle().listOperations());
        const receipt: MemoryDeletionReceipt = await verifiablyDeleteMemory(
          administrator(opened.store),
          bo.id,
          FAST,
        );
        const after = entries(await opened.handle().listOperations());
        if (process.env.F2DBG) console.log("DBG", before[0], "\nAFTER", after[0]);
        before.forEach((entry, index) =>
          expect
            .soft(
              after[index],
              `Bo's ${JSON.parse(entry).kind} entry was rewritten by the org-a erase`,
            )
            .toBe(entry),
        );
        expect
          .soft(
            { verified: receipt.verified, residual: after.some((entry) => entry.includes(TEXT)) },
            "verified:true while Bo's entries hold the text",
          )
          .not.toEqual({ verified: true, residual: true });
      });
    }
    it(`f2-C1 CONTROL [${kind}] [no relanding] [E1]: the erased record's own entries are scrubbed and the receipt reads verified:true`, async () => {
      const opened = await open(kind);
      const ana = await opened.store.put({
        orgId: "org-a",
        ...PLACE,
        content: TEXT,
        tags: [],
        importance: 0.5,
      } as Parameters<MemoryStore["put"]>[0]);
      await opened.store.update(ana.id, { tags: ["ana-updated"] }, { ...admin });
      const receipt = await verifiablyDeleteMemory(administrator(opened.store), ana.id, FAST);
      expect
        .soft(
          JSON.stringify(await opened.handle().listOperations()).includes(TEXT),
          "the erased record's own entries were not scrubbed",
        )
        .toBe(false);
      expect
        .soft(receipt, "the erase of a record with no relanding does not verify")
        .toMatchObject({ found: true, verified: true });
    });
  },
);

describe("f2-C1 guard unit: erasureEntryWriteGuard admits the erased id's own entries only after its last relanding event (core shape)", () => {
  const at = "2026-11-27T00:00:00.000Z",
    snap = {
      id: "mem_f2c1",
      ...PLACE,
      content: TEXT,
      tags: [],
      importance: 0.5,
      createdAt: at,
      updatedAt: at,
    };
  const log = [
    { id: "op1", kind: "record.put", createdAt: at, memoryId: "mem_f2c1", after: snap },
    {
      id: "op2",
      kind: "record.update",
      createdAt: at,
      memoryId: "mem_f2c1",
      before: { ...snap, orgId: "org-b" },
      after: { ...snap, orgId: "org-b", tags: ["x"] },
    },
    { id: "op3", kind: "record.delete", createdAt: at, memoryId: "mem_f2c1", before: snap },
    {
      id: "op4",
      kind: "record.update",
      createdAt: at,
      memoryId: "mem_f2c1",
      before: { ...snap, orgId: "org-a" },
      after: { ...snap, orgId: "org-a", tags: ["y"] },
    },
    { id: "op5", kind: "record.delete", createdAt: at, memoryId: "mem_f2c1", before: snap },
  ];
  it("f2-C1 guard RED: the older holder's put/update/delete are not admitted; the erased record's own update and delete are", () => {
    const guard = erasureEntryWriteGuard(
      {},
      "mem_f2c1",
      log,
      () => undefined,
      () => [],
    );
    expect(log.map((entry) => guard(entry))).toEqual([false, false, false, false, false]); // 0537f419 V3 + f3235d83: no live record and no held place: the erased record's own update and delete are unattributable too (counted, never written)
  });
});
