import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8f (writer F, fi-security 0537f419 V4 for restores). Evidence class: deterministic fixtures through public entry points (put, exportSnapshot,
// restoreSnapshot with replaceOperations, verifiablyDeleteMemory, createTenantScopedMemoryStore, a fresh File handle). No model, no network. Synthetic canaries.
//
// RED: a whole-store restore with replaceOperations carries a CRAFTED log entry of a live record's id (another organization, no organization, another owner).
// The log position puts it inside the live record's life, but this store never wrote it: an erase of the live record leaves it BYTE-IDENTICAL, counted, and
// the receipt reads verified:false. Controls: an honest restore of this store's own export keeps its entries byte-identical, and an erase after it scrubs
// the record's own entries and reads verified:true.

const ATEXT = "Ana ZZV38F_SYNTH_ORGA note";
const BTEXT = "Bo ZZV38F_SYNTH_CANARY crafted note";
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
async function open(kind: Kind): Promise<{ store: Store; handle: () => Store }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38f-"));
  dirs.push(dir);
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    return { store, handle: () => store };
  }
  const file = path.join(dir, "memory.json"),
    plain = kind === "file-plain" ? { encryption: false as const } : {};
  const make = () => new FileMemoryStore(file, { tenancy: "multi-tenant", ...plain } as never);
  return { store: make(), handle: make };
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
const ops = async (store: Store) =>
  (await store.listOperations({ allTenants: true } as never)).map((op) => JSON.stringify(op));
const CRAFTED: Array<[string, Record<string, unknown>]> = [
  ["another organization (org-b)", { orgId: "org-b" }],
  ["no organization (unproven)", {}],
  ["the same organization, another owner (owner-b)", { orgId: "org-a", ownerId: "owner-zz-b" }],
];
const ERASES = ["erase-admin", "erase-view", "fresh-handle"] as const;
async function erase(end: (typeof ERASES)[number], opened: { handle: () => Store }, id: string) {
  const via =
    end === "erase-view"
      ? createTenantScopedMemoryStore(
          opened.handle() as MemoryStore,
          { ...PLACE, orgId: "org-a" } as never,
          { tenancy: "multi-tenant" } as never,
        )
      : administrator(opened.handle() as MemoryStore);
  return verifiablyDeleteMemory(via, id, FAST);
}

describe("V4 restore (v3.8f): a crafted entry a replaceOperations restore carried in is not attributed by its log position", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const [label, change] of CRAFTED)
      for (const end of ERASES) {
        if (kind === "inmemory" && end === "fresh-handle") continue; // an in-memory store has no second handle
        it(`v4r RED [${kind}] [crafted ${label}] [${end}]: the crafted entry stays byte-identical and the receipt reads verified:false`, async () => {
          const opened = await open(kind);
          const ana = await opened.store.put({
            orgId: "org-a",
            ...PLACE,
            content: ATEXT,
            tags: [],
            importance: 0.5,
          } as never);
          const bundle = (await opened.store.exportSnapshot({ ...admin } as never)) as unknown as {
            operations: Array<Record<string, unknown>>;
          };
          const at = new Date().toISOString(),
            snap = {
              id: ana.id,
              ...PLACE,
              content: BTEXT,
              tags: [],
              importance: 0.5,
              createdAt: at,
              updatedAt: at,
              ...change,
            };
          const crafted = {
            id: "memop_v38f_crafted",
            kind: "record.update",
            createdAt: at,
            memoryId: ana.id,
            before: snap,
            after: { ...snap, tags: ["crafted"] },
          };
          await opened.handle().restoreSnapshot(
            { ...bundle, operations: [...bundle.operations, crafted] } as never,
            {
              ...admin,
              replaceOperations: true,
              allowFingerprintMismatch: true,
              orgId: "org-a",
            } as never,
          );
          const pre = (await ops(opened.handle())).filter(
            (entry) => entry.includes(BTEXT) && entry.startsWith('{"id":"memop_v38f_crafted"'),
          );
          expect(pre.length, "fixture: the crafted entry is held").toBe(1);
          const receipt = await erase(end, opened, ana.id);
          await opened.handle().put({
            orgId: "org-a",
            ...PLACE,
            sessionId: "session-z",
            content: "unrelated",
            tags: [],
            importance: 0.5,
          } as never); // a later publish (the File scrub)
          const post = await ops(opened.handle());
          expect
            .soft(
              pre.filter((entry) => !post.includes(entry)).length,
              "the erase wrote an entry a restore carried in",
            )
            .toBe(0);
          expect
            .soft(receipt.verified, "verified:true while the crafted entry holds its text")
            .toBe(false);
        });
      }
});

describe("V4 restore controls (v3.8f): an honest restore of the store's own export stays attributable and byte-identical", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const end of ERASES) {
      if (kind === "inmemory" && end === "fresh-handle") continue;
      it(`v4r control [${kind}] [${end}]: export, restore with replaceOperations, erase: the log is the bundle's, own entries scrubbed, verified:true`, async () => {
        const opened = await open(kind);
        const ana = await opened.store.put({
          orgId: "org-a",
          ...PLACE,
          content: ATEXT,
          tags: [],
          importance: 0.5,
        } as never);
        await opened.store.update(ana.id, { tags: ["ana-updated"] }, { ...admin } as never);
        const bundle = (await opened.store.exportSnapshot({ ...admin } as never)) as unknown as {
          operations: unknown[];
        };
        await opened
          .handle()
          .restoreSnapshot(bundle as never, { ...admin, replaceOperations: true } as never);
        const restored = await ops(opened.handle());
        expect(
          restored.slice(0, -1),
          "the honest restore's log is the bundle's, byte for byte",
        ).toEqual(bundle.operations.map((op) => JSON.stringify(op)));
        expect(
          restored.filter((entry) => entry.includes(ATEXT)).length,
          "fixture: Ana's own entries hold Ana's text",
        ).toBeGreaterThan(0);
        const receipt = await erase(end, opened, ana.id);
        await opened.handle().put({
          orgId: "org-a",
          ...PLACE,
          sessionId: "session-z",
          content: "unrelated",
          tags: [],
          importance: 0.5,
        } as never);
        expect
          .soft(
            (await ops(opened.handle())).filter((entry) => entry.includes(ATEXT)).length,
            "Ana's own entries were left",
          )
          .toBe(0);
        expect.soft(receipt.verified, "the honest restore's erase reads verified:false").toBe(true);
      });
    }
});

// Adversarial cells (v3.8f item 3): the store-held set is not forged by a bundle field, survives a restore of a restore, a second store and a
// fresh handle, an erase of another record in between, and a damaged document key fails closed (every entry unattributable).
describe("V4 restore adversarial (v3.8f)", () => {
  async function crafted(
    opened: { store: Store; handle: () => Store },
    extra: Record<string, unknown> = {},
  ) {
    const ana = await opened.store.put({
      orgId: "org-a",
      ...PLACE,
      content: ATEXT,
      tags: [],
      importance: 0.5,
    } as never);
    const bundle = (await opened.store.exportSnapshot({ ...admin } as never)) as unknown as {
      operations: Array<Record<string, unknown>>;
    };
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
    const entry = {
      id: "memop_v38f_crafted",
      kind: "record.update",
      createdAt: at,
      memoryId: ana.id,
      before: snap,
      after: { ...snap, tags: ["crafted"] },
    };
    await opened.handle().restoreSnapshot(
      { ...bundle, operations: [...bundle.operations, entry], ...extra } as never,
      {
        ...admin,
        replaceOperations: true,
        allowFingerprintMismatch: true,
        orgId: "org-a",
      } as never,
    );
    return ana;
  }
  async function eraseAndCheck(opened: { handle: () => Store }, id: string) {
    const pre = (await ops(opened.handle())).filter(
      (entry) => entry.includes(BTEXT) && entry.startsWith('{"id":"memop_v38f_crafted"'),
    );
    expect(pre.length, "fixture: the crafted entry is held").toBe(1);
    const receipt = await verifiablyDeleteMemory(
      administrator(opened.handle() as MemoryStore),
      id,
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
    const post = await ops(opened.handle());
    expect
      .soft(
        pre.filter((entry) => !post.includes(entry)).length,
        "the erase wrote an entry a restore carried in",
      )
      .toBe(0);
    expect.soft(receipt.verified).toBe(false);
  }
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const) {
    it(`v4r adv [${kind}] forge: a bundle field naming the store's set (restoreCarriedEntryIds: []) marks nothing off`, async () => {
      const opened = await open(kind);
      const ana = await crafted(opened, { restoreCarriedEntryIds: [], omegaRestoreCarried: [] });
      await eraseAndCheck(opened, ana.id);
    });
    it(`v4r adv [${kind}] restore of a restore: the store's export (holding the crafted entry) restored again keeps it marked`, async () => {
      const opened = await open(kind);
      const ana = await crafted(opened);
      const again = await opened.handle().exportSnapshot({ ...admin } as never);
      await opened
        .handle()
        .restoreSnapshot(again as never, { ...admin, replaceOperations: true } as never);
      await eraseAndCheck(opened, ana.id);
    });
    it(`v4r adv [${kind}] another record erased in between: the crafted entry stays marked`, async () => {
      const opened = await open(kind);
      const ana = await crafted(opened);
      const other = await opened.handle().put({
        orgId: "org-a",
        ...PLACE,
        sessionId: "session-o",
        content: "other note",
        tags: [],
        importance: 0.5,
      } as never);
      await verifiablyDeleteMemory(administrator(opened.handle() as MemoryStore), other.id, FAST);
      await eraseAndCheck(opened, ana.id);
    });
    it(`v4r adv [${kind}] two stores: a store holding a record restores another store's honest export; the carried entries are counted, not written`, async () => {
      const opened = await open(kind),
        source = await open(kind);
      const ana = await source.store.put({
        orgId: "org-a",
        ...PLACE,
        content: ATEXT,
        tags: [],
        importance: 0.5,
      } as never);
      await opened.store.put({
        orgId: "org-a",
        ...PLACE,
        sessionId: "session-o",
        content: "held here",
        tags: [],
        importance: 0.5,
      } as never);
      await opened
        .handle()
        .restoreSnapshot(
          (await source.store.exportSnapshot({ ...admin } as never)) as never,
          { ...admin, replaceOperations: true } as never,
        );
      const pre = (await ops(opened.handle())).filter(
        (entry) => entry.includes(ATEXT) && !entry.includes('"snapshot.restore"'),
      );
      expect(pre.length).toBeGreaterThan(0);
      const receipt = await verifiablyDeleteMemory(
        administrator(opened.handle() as MemoryStore),
        ana.id,
        FAST,
      );
      const post = await ops(opened.handle());
      expect.soft(pre.filter((entry) => !post.includes(entry)).length).toBe(0);
      expect.soft(receipt.verified).toBe(false);
    });
  }
  it("v4r adv [file-plain] a damaged document key (not a list of ids) marks every entry: unknown provenance is unattributable", async () => {
    const opened = await open("file-plain");
    const ana = await crafted(opened);
    const file = (opened.store as unknown as { filePath: string }).filePath,
      { readFile, writeFile } = await import("node:fs/promises");
    const doc = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    expect(
      Array.isArray(doc.restoreCarriedEntryIds),
      "fixture: the store wrote its set with the document",
    ).toBe(true);
    doc.restoreCarriedEntryIds = "damaged";
    await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`);
    const receipt = await verifiablyDeleteMemory(
      administrator(opened.handle() as MemoryStore),
      ana.id,
      FAST,
    );
    expect.soft(receipt.verified).toBe(false);
    expect
      .soft(
        (await ops(opened.handle())).some(
          (entry) => entry.includes(ATEXT) && !entry.includes('"snapshot.restore"'),
        ),
        "own entries are left: every entry is unattributable",
      )
      .toBe(true);
  });
});

// v3.8f: an entry with no snapshot proves no organization; in a multi-tenant store a restore-carried one is counted and not written.
describe("V4 restore, an entry with no snapshot (v3.8f)", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const) {
    it(`v4r adv [${kind}] a crafted entry with no snapshot (metadata only) of a live record's id stays byte-identical, verified:false`, async () => {
      const opened = await open(kind);
      const ana = await opened.store.put({
        orgId: "org-a",
        ...PLACE,
        content: ATEXT,
        tags: [],
        importance: 0.5,
      } as never);
      const bundle = (await opened.store.exportSnapshot({ ...admin } as never)) as unknown as {
        operations: Array<Record<string, unknown>>;
      };
      const crafted = {
        id: "memop_v38f_crafted",
        kind: "record.delete",
        createdAt: new Date().toISOString(),
        actorUserId: "bo-zz",
        memoryId: ana.id,
        metadata: { note: BTEXT },
      };
      await opened.handle().restoreSnapshot(
        { ...bundle, operations: [...bundle.operations, crafted] } as never,
        {
          ...admin,
          replaceOperations: true,
          allowFingerprintMismatch: true,
          orgId: "org-a",
        } as never,
      );
      const pre = (await ops(opened.handle())).filter(
        (entry) => entry.includes(BTEXT) && entry.startsWith('{"id":"memop_v38f_crafted"'),
      );
      expect(pre.length, "fixture: the crafted entry is held").toBe(1);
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
      const post = await ops(opened.handle());
      expect
        .soft(
          pre.filter((entry) => !post.includes(entry)).length,
          "the erase wrote an entry a restore carried in",
        )
        .toBe(0);
      expect.soft(receipt.verified).toBe(false);
    });
  }
});
