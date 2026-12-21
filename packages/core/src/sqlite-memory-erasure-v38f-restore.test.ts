import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  verifiablyDeleteMemory,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8f (writer F, fi-security 0537f419 V4 for restores) on core SQLite. Evidence class: deterministic fixtures through public entry points
// (SqliteMemoryStore put, exportSnapshot, restoreSnapshot with replaceOperations, verifiablyDeleteMemory, createTenantScopedMemoryStore, a reopened
// database). No model, no network. Synthetic canaries.
// RED: a whole-store restore with replaceOperations carries a crafted log entry of a live record's id; an erase leaves it BYTE-IDENTICAL and the receipt
// reads verified:false. Control: an honest restore of the store's own export keeps its log byte-identical, and the erase after it reads verified:true.

const ATEXT = "Ana ZZV38F_SQLITE_ORGA note";
const BTEXT = "Bo ZZV38F_SQLITE_CANARY crafted note";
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
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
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
const ops = async (store: SqliteMemoryStore) =>
  (await store.listOperations({ allTenants: true } as never)).map((op) => JSON.stringify(op));
const CRAFTED: Array<[string, Record<string, unknown>]> = [
  ["another organization (org-b)", { orgId: "org-b" }],
  ["no organization (unproven)", {}],
  ["the same organization, another owner (owner-b)", { orgId: "org-a", ownerId: "owner-zz-b" }],
];
const ERASES = ["erase-admin", "erase-view", "fresh-handle"] as const;
async function opened(): Promise<{
  store: SqliteMemoryStore;
  reopen: () => Promise<SqliteMemoryStore>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38f-sqlite-"));
  dirs.push(dir);
  const file = join(dir, "mem.db"),
    store = await SqliteMemoryStore.open(file, { tenancy: "multi-tenant" });
  stores.push(store);
  return {
    store,
    reopen: async () => {
      store.close();
      const fresh = await SqliteMemoryStore.open(file, { tenancy: "multi-tenant" });
      stores.push(fresh);
      return fresh;
    },
  };
}
async function erase(
  end: (typeof ERASES)[number],
  at: { store: SqliteMemoryStore; reopen: () => Promise<SqliteMemoryStore> },
  id: string,
) {
  const store = end === "fresh-handle" ? await at.reopen() : at.store;
  const via =
    end === "erase-view"
      ? createTenantScopedMemoryStore(
          store as unknown as MemoryStore,
          { ...PLACE, orgId: "org-a" } as never,
          { tenancy: "multi-tenant" } as never,
        )
      : administrator(store);
  return { store, receipt: await verifiablyDeleteMemory(via, id, FAST) };
}

describe("V4 restore on core SQLite (v3.8f): a crafted entry a replaceOperations restore carried in is not attributed by its log position", () => {
  for (const [label, change] of CRAFTED)
    for (const end of ERASES) {
      it(`v4r-sqlite RED [crafted ${label}] [${end}]: the crafted entry stays byte-identical and the receipt reads verified:false`, {
        timeout: 60_000,
      }, async () => {
        const at = await opened();
        const ana = await at.store.put({
          orgId: "org-a",
          ...PLACE,
          content: ATEXT,
          tags: [],
          importance: 0.5,
        } as never);
        const bundle = (await at.store.exportSnapshot({ ...admin } as never)) as unknown as {
          operations: Array<Record<string, unknown>>;
        };
        const now = new Date().toISOString(),
          snap = {
            id: ana.id,
            ...PLACE,
            content: BTEXT,
            tags: [],
            importance: 0.5,
            createdAt: now,
            updatedAt: now,
            ...change,
          };
        const crafted = {
          id: "memop_v38f_crafted",
          kind: "record.update",
          createdAt: now,
          memoryId: ana.id,
          before: snap,
          after: { ...snap, tags: ["crafted"] },
        };
        await at.store.restoreSnapshot(
          { ...bundle, operations: [...bundle.operations, crafted] } as never,
          {
            ...admin,
            replaceOperations: true,
            allowFingerprintMismatch: true,
            orgId: "org-a",
          } as never,
        );
        const pre = (await ops(at.store)).filter(
          (entry) => entry.includes(BTEXT) && entry.startsWith('{"id":"memop_v38f_crafted"'),
        );
        expect(pre.length, "fixture: the crafted entry is held").toBe(1);
        const { store, receipt } = await erase(end, at, ana.id);
        const post = await ops(store);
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
  for (const end of ERASES) {
    it(`v4r-sqlite control [${end}]: export, restore with replaceOperations, erase: the log is the bundle's, own rows scrubbed, verified:true`, {
      timeout: 60_000,
    }, async () => {
      const at = await opened();
      const ana = await at.store.put({
        orgId: "org-a",
        ...PLACE,
        content: ATEXT,
        tags: [],
        importance: 0.5,
      } as never);
      const bundle = (await at.store.exportSnapshot({ ...admin } as never)) as unknown as {
        operations: unknown[];
      };
      await at.store.restoreSnapshot(
        bundle as never,
        { ...admin, replaceOperations: true } as never,
      );
      const restored = await ops(at.store);
      expect(
        restored.slice(0, -1),
        "the honest restore's log is the bundle's, byte for byte",
      ).toEqual(bundle.operations.map((op) => JSON.stringify(op)));
      const { store, receipt } = await erase(end, at, ana.id);
      expect
        .soft(
          (await ops(store)).filter((entry) => entry.includes(ATEXT)).length,
          "Ana's own rows were left",
        )
        .toBe(0);
      expect.soft(receipt.verified, "the honest restore's erase reads verified:false").toBe(true);
    });
  }
});

// Adversarial cells (v3.8f item 3) on core SQLite: a bundle field does not forge the store's column, a restore of a restore keeps the mark, and
// a second store that holds a record and restores another store's honest export counts the carried rows (fail closed).
describe("V4 restore adversarial on core SQLite (v3.8f)", () => {
  async function crafted(at: { store: SqliteMemoryStore }, extra: Record<string, unknown> = {}) {
    const ana = await at.store.put({
      orgId: "org-a",
      ...PLACE,
      content: ATEXT,
      tags: [],
      importance: 0.5,
    } as never);
    const bundle = (await at.store.exportSnapshot({ ...admin } as never)) as unknown as {
      operations: Array<Record<string, unknown>>;
    };
    const now = new Date().toISOString(),
      snap = {
        id: ana.id,
        ...PLACE,
        content: BTEXT,
        tags: [],
        importance: 0.5,
        createdAt: now,
        updatedAt: now,
      };
    const entry = {
      id: "memop_v38f_crafted",
      kind: "record.update",
      createdAt: now,
      memoryId: ana.id,
      before: snap,
      after: { ...snap, tags: ["crafted"] },
      restore_carried: 0,
      ...extra,
    };
    await at.store.restoreSnapshot(
      { ...bundle, operations: [...bundle.operations, entry], restoreCarriedEntryIds: [] } as never,
      {
        ...admin,
        replaceOperations: true,
        allowFingerprintMismatch: true,
        orgId: "org-a",
      } as never,
    );
    return ana;
  }
  async function check(store: SqliteMemoryStore, id: string) {
    const pre = (await ops(store)).filter(
      (entry) => entry.includes(BTEXT) && entry.startsWith('{"id":"memop_v38f_crafted"'),
    );
    expect(pre.length, "fixture: the crafted entry is held").toBe(1);
    const receipt = await verifiablyDeleteMemory(administrator(store), id, FAST);
    const post = await ops(store);
    expect
      .soft(
        pre.filter((entry) => !post.includes(entry)).length,
        "the erase wrote an entry a restore carried in",
      )
      .toBe(0);
    expect.soft(receipt.verified).toBe(false);
  }
  it("v4r-sqlite adv forge: an entry field and a bundle field naming the column (restore_carried: 0, restoreCarriedEntryIds: []) mark nothing off", {
    timeout: 60_000,
  }, async () => {
    const at = await opened();
    const ana = await crafted(at);
    await check(at.store, ana.id);
  });
  it("v4r-sqlite adv restore of a restore after a reopen: the store's export (holding the crafted entry) restored again keeps it marked", {
    timeout: 60_000,
  }, async () => {
    const at = await opened();
    const ana = await crafted(at),
      store = await at.reopen();
    await store.restoreSnapshot(
      (await store.exportSnapshot({ ...admin } as never)) as never,
      { ...admin, replaceOperations: true } as never,
    );
    await check(store, ana.id);
  });
  it("v4r-sqlite adv two stores: a store holding a record restores another store's honest export; the carried rows are counted, not written", {
    timeout: 60_000,
  }, async () => {
    const at = await opened(),
      source = await opened();
    const ana = await source.store.put({
      orgId: "org-a",
      ...PLACE,
      content: ATEXT,
      tags: [],
      importance: 0.5,
    } as never);
    await at.store.put({
      orgId: "org-a",
      ...PLACE,
      sessionId: "session-o",
      content: "held here",
      tags: [],
      importance: 0.5,
    } as never);
    await at.store.restoreSnapshot(
      (await source.store.exportSnapshot({ ...admin } as never)) as never,
      { ...admin, replaceOperations: true } as never,
    );
    const pre = (await ops(at.store)).filter(
      (entry) => entry.includes(ATEXT) && !entry.includes('"snapshot.restore"'),
    );
    expect(pre.length).toBeGreaterThan(0);
    const receipt = await verifiablyDeleteMemory(administrator(at.store), ana.id, FAST);
    const post = await ops(at.store);
    expect.soft(pre.filter((entry) => !post.includes(entry)).length).toBe(0);
    expect.soft(receipt.verified).toBe(false);
  });
});
