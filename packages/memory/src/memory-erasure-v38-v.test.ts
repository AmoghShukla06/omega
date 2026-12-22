import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  erasureEntryWriteGuard,
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryStore,
} from "./stores/memory.js";

// v3.8 (lead steer 2 on the fi-security delta read of 521a7cdd, record 0537f419: V2, V3, V4 and the N1 store-level negative cells). Evidence class:
// deterministic fixtures through public entry points (put, update, delete, exportSnapshot, restoreSnapshot, importPortableState, verifiablyDeleteMemory, a
// fresh handle's put) plus guard cells on the exported write guard. No model, no network. Synthetic canaries only.
//
// V2: a boundary is dropped only when the holder it ENDED is proven too: Bo (another organization, or one that cannot be proven) between two boundaries stays.
// V3: an erased id with no place (an id an import carried onto the erased list) writes none of its own entries: they cannot be attributed.
// V4: an entry an administrator's import appended is not attributed by its position in the log: it is not written by an erase of the id.
// N1 negative: a round trip whose restored copy has another organization, owner, scope or bound id, or no organization in a multi-tenant store, leaves the
// earlier entries BYTE-IDENTICAL and the receipt reads verified:false.

const ATEXT = "Ana ZZV38_V_SYNTH_ORGA note";
const BTEXT = "Bo ZZV38_V_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-keyed" | "file-plain";
type Store = InMemoryMemoryStore | FileMemoryStore;
async function open(
  kind: Kind,
): Promise<{ store: Store; handle: () => Store; single: () => Store | undefined; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38-v-"));
  dirs.push(dir);
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    return { store, handle: () => store, single: () => undefined, dir };
  }
  const file = path.join(dir, "memory.json"),
    plain = kind === "file-plain" ? { encryption: false as const } : {};
  const make = () => new FileMemoryStore(file, { tenancy: "multi-tenant", ...plain } as never);
  return {
    store: make(),
    handle: make,
    single: () => new FileMemoryStore(file, { tenancy: "single-org", ...plain } as never),
    dir,
  };
}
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
async function snapshotHolding(
  kind: Kind,
  dir: string,
  record: Record<string, unknown>,
): Promise<unknown> {
  const other =
    kind === "inmemory"
      ? new InMemoryMemoryStore({ tenancy: "multi-tenant" })
      : new FileMemoryStore(
          path.join(dir, `other-${Math.abs(JSON.stringify(record).length)}.json`),
          {
            tenancy: "multi-tenant",
            ...(kind === "file-plain" ? { encryption: false } : {}),
          } as never,
        );
  const now = new Date().toISOString();
  await other.importPortableState({
    records: [
      { tags: [], importance: 0.5, metadata: {}, createdAt: now, updatedAt: now, ...record },
    ],
    blocks: [],
    links: [],
    operations: [],
  } as never);
  return other.exportSnapshot({ ...admin } as never);
}
const ops = async (opened: { handle: () => Store }) =>
  (await opened.handle().listOperations({ allTenants: true } as never)).map((op) =>
    JSON.stringify(op),
  );

describe("V2 (v3.8): a boundary is dropped only when the holder it ended is proven too", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const holder of ["org-b", "org-less via a single-org handle (unproven)"] as const) {
      if (kind === "inmemory" && holder !== "org-b") continue;
      it(`v2 RED [${kind}] [Bo ${holder} between two boundaries]: Ana put, delete; Bo lands, updates, is deleted; a restore relands Ana; erase Ana: Bo's entries byte-identical, verified:false`, async () => {
        const opened = await open(kind);
        const ana = await opened.store.put({
          orgId: "org-a",
          ...PLACE,
          content: ATEXT,
          tags: [],
          importance: 0.5,
        } as never);
        const sAna = await opened.store.exportSnapshot({ ...admin } as never);
        expect(await opened.handle().delete(ana.id, { ...admin } as never)).toBe(true);
        const now = new Date().toISOString(),
          writer = holder === "org-b" ? opened.handle() : opened.single()!;
        await writer.importPortableState({
          records: [
            {
              id: ana.id,
              ...(holder === "org-b" ? { orgId: "org-b" } : {}),
              ...PLACE,
              content: BTEXT,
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
        } as never);
        await (holder === "org-b" ? opened.handle() : opened.single()!).update(
          ana.id,
          { tags: ["bo-updated"] },
          { ...admin } as never,
        );
        expect(
          await (holder === "org-b" ? opened.handle() : opened.single()!).delete(ana.id, {
            ...admin,
          } as never),
        ).toBe(true);
        await opened.handle().restoreSnapshot(sAna as never, { ...admin } as never);
        const pre = (await ops(opened)).filter((entry) => entry.includes(BTEXT));
        expect(pre.length, "fixture: Bo's entries hold Bo's text").toBeGreaterThan(0);
        const receipt = await verifiablyDeleteMemory(
          administrator(opened.handle() as MemoryStore),
          ana.id,
          FAST,
        );
        await opened.handle().put({
          orgId: "org-a",
          ...PLACE,
          sessionId: "session-z",
          content: "unrelated",
          tags: [],
          importance: 0.5,
        } as never); // a later publish (the File scrub)
        const post = await ops(opened);
        expect
          .soft(
            pre.filter((entry) => !post.includes(entry)).length,
            "Bo's entries were written by org-a's erase",
          )
          .toBe(0);
        expect
          .soft(receipt.verified, "verified:true while Bo's entries hold Bo's text")
          .toBe(false);
      });
    }
});

describe("V3 (v3.8): an erased id with no place writes none of its own entries", () => {
  for (const kind of ["file-keyed", "file-plain"] as const) {
    it(`v3 RED [${kind}]: Bo (org-b) plain-deleted, then an import carries Bo's id onto the erased list: the File scrub leaves Bo's entries byte-identical`, async () => {
      const opened = await open(kind);
      const bo = await opened.store.put({
        orgId: "org-b",
        ...PLACE,
        content: BTEXT,
        tags: [],
        importance: 0.5,
      } as never);
      await opened.store.update(bo.id, { tags: ["bo-updated"] }, { ...admin } as never);
      expect(await opened.handle().delete(bo.id, { ...admin } as never)).toBe(true);
      const pre = (await ops(opened)).filter((entry) => entry.includes(BTEXT));
      expect(pre.length).toBeGreaterThan(0);
      await opened.handle().importPortableState({
        records: [],
        blocks: [],
        links: [],
        operations: [],
        erasedIds: [bo.id],
      } as never);
      await opened.handle().put({
        orgId: "org-a",
        ...PLACE,
        sessionId: "session-z",
        content: "unrelated",
        tags: [],
        importance: 0.5,
      } as never);
      await (opened.handle() as FileMemoryStore)
        .listTombstones?.({ ...admin } as never)
        .catch(() => undefined);
      const post = await ops(opened);
      expect
        .soft(
          pre.filter((entry) => !post.includes(entry)).length,
          "the scrub wrote Bo's entries for an id with no place",
        )
        .toBe(0);
    });
  }
  // v3.8e (0537f419 V3, f3235d83 ruling 1): un-skipped; the erase guard itself (a caller's redactMemoryOperations of a plain-deleted id with no place)
  // writes none of the id's own entries. The cell stays as written.
  it("v3 guard RED (OPEN): the erase guard of an id with no live record and no held place writes none of its own entries", () => {
    const at = "2026-11-27T00:00:00.000Z",
      snap = {
        id: "mem_v3",
        ...PLACE,
        content: BTEXT,
        tags: [],
        importance: 0.5,
        createdAt: at,
        updatedAt: at,
      };
    const log = [
      { id: "op1", kind: "record.put", createdAt: at, memoryId: "mem_v3", after: snap },
      { id: "op2", kind: "record.delete", createdAt: at, memoryId: "mem_v3", before: snap },
    ];
    const guard = erasureEntryWriteGuard(
      {},
      "mem_v3",
      log,
      () => undefined,
      () => [],
    );
    expect(log.map((entry) => guard(entry))).toEqual([false, false]);
  });
});

describe("V4 (v3.8): an entry an administrator's import appended is not attributed by its position", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const) {
    it(`v4 RED [${kind}]: Ana (org-a) live; an import appends an entry of Ana's id holding Bo's text; erase Ana: the appended entry byte-identical, verified:false`, async () => {
      const opened = await open(kind);
      const ana = await opened.store.put({
        orgId: "org-a",
        ...PLACE,
        content: ATEXT,
        tags: [],
        importance: 0.5,
      } as never);
      const at = new Date().toISOString(),
        snap = {
          id: ana.id,
          ...PLACE,
          content: BTEXT,
          tags: [],
          importance: 0.5,
          createdAt: at,
          updatedAt: at,
        };
      await opened.handle().importPortableState({
        records: [],
        blocks: [],
        links: [],
        operations: [
          {
            id: "memop_v38_v4_imported",
            kind: "record.update",
            createdAt: at,
            memoryId: ana.id,
            before: snap,
            after: { ...snap, tags: ["x"] },
          },
        ],
      } as never);
      const pre = (await ops(opened)).filter((entry) => entry.includes(BTEXT));
      expect(pre.length, "fixture: the appended entry is held").toBe(1);
      const receipt = await verifiablyDeleteMemory(
        administrator(opened.handle() as MemoryStore),
        ana.id,
        FAST,
      );
      await opened.handle().put({
        orgId: "org-a",
        ...PLACE,
        sessionId: "session-z",
        content: "unrelated",
        tags: [],
        importance: 0.5,
      } as never);
      const post = await ops(opened);
      expect
        .soft(
          pre.filter((entry) => !post.includes(entry)).length,
          "org-a's erase wrote an entry an import appended",
        )
        .toBe(0);
      expect
        .soft(receipt.verified, "verified:true while the appended entry holds the text")
        .toBe(false);
    });
  }
});

describe("N1 store-level negative cells (v3.8): a round trip whose restored copy is not proven the erased record's leaves the earlier entries", () => {
  const variants: Array<[string, Record<string, unknown>, boolean]> = [
    ["another organization (org-b)", { orgId: "org-b" }, false],
    ["another owner (owner-b)", { orgId: "org-a", ownerId: "owner-zz-b" }, false],
    ["no organization in a multi-tenant store (unproven)", {}, true],
    ["another scope (workspace)", { orgId: "org-a", scope: "workspace" }, false],
    ["another bound id (session-b)", { orgId: "org-a", sessionId: "session-zz-b" }, false],
  ];
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const [label, change, orgless] of variants) {
      if (orgless && kind === "inmemory") continue;
      it(`n1neg RED [${kind}] [restored copy with ${label}]: Ana's earlier entries byte-identical, verified:false`, async () => {
        const opened = await open(kind);
        const ana = await opened.store.put({
          orgId: "org-a",
          ...PLACE,
          content: ATEXT,
          tags: [],
          importance: 0.5,
        } as never);
        expect(await opened.handle().delete(ana.id, { ...admin } as never)).toBe(true);
        const record = { id: ana.id, ...PLACE, content: "restored copy", ...change } as Record<
          string,
          unknown
        >;
        if (orgless) {
          const now = new Date().toISOString();
          await opened.single()!.importPortableState({
            records: [
              {
                tags: [],
                importance: 0.5,
                metadata: {},
                createdAt: now,
                updatedAt: now,
                ...record,
              },
            ],
            blocks: [],
            links: [],
            operations: [],
          } as never);
        } else
          await opened
            .handle()
            .restoreSnapshot(
              (await snapshotHolding(kind, opened.dir, record)) as never,
              { ...admin } as never,
            );
        const pre = (await ops(opened)).filter((entry) => entry.includes(ATEXT));
        expect(pre.length, "fixture: Ana's entries hold Ana's text").toBeGreaterThan(0);
        const receipt = await verifiablyDeleteMemory(
          administrator(opened.handle() as MemoryStore),
          ana.id,
          FAST,
        );
        await opened.handle().put({
          orgId: "org-a",
          ...PLACE,
          sessionId: "session-z",
          content: "unrelated",
          tags: [],
          importance: 0.5,
        } as never);
        const post = await ops(opened);
        expect
          .soft(
            pre.filter((entry) => !post.includes(entry)).length,
            "the erase of the restored copy wrote Ana's earlier entries",
          )
          .toBe(0);
        expect
          .soft(receipt.verified, "verified:true while Ana's earlier entries hold Ana's text")
          .toBe(false);
      });
    }
});
