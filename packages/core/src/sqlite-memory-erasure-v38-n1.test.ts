import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  InMemoryMemoryStore,
  verifiablyDeleteMemory,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8 item 3 (N1 on core SQLite; v3.7 did not run it). Evidence class: deterministic fixtures through public entry points (SqliteMemoryStore
// put/update/delete/exportSnapshot/restoreSnapshot/listOperations, verifiablyDeleteMemory, createTenantScopedMemoryStore). No model, no network.
//
// Repro A: put Ana (org-a); sWith = exportSnapshot(); plain delete; restoreSnapshot(sWith); erase Ana through the store (administrator), an
// administrator proxy and an org-a tenant view (a multi-tenant store's own list needs an identity, so the administrator proxy is the store route).
// Control: the same snapshot restored with no delete. SqliteMemoryStore has no tombstone layer and no update method, so the park/unpark and the
// update+restore controls do not apply to it. The property pinned in every cell: the receipt
// is never verified:true while Ana's text is in the log (a false receipt); the table row (verified, text left) is printed with OME69_N1_TABLE=1.

const TEXT = "Ana ZZV38_N1_SQLITE_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
const rows: string[] = [];
afterAll(async () => {
  if (process.env.OME69_N1_TABLE) console.log(`OME69_N1_TABLE\n${rows.join("\n")}`);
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

describe("N1 on core SQLite (v3.8 item 3)", () => {
  for (const shape of [
    "repro A (delete, restore)",
    "control: same snapshot restored, no delete",
  ] as const)
    for (const route of ["admin proxy", "org-a view"] as const) {
      it(`n1-sqlite [${shape}] [${route}]: no verified:true while Ana's text is in the log`, {
        timeout: 60_000,
      }, async () => {
        const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38-n1-sqlite-"));
        dirs.push(dir);
        const store = await SqliteMemoryStore.open(join(dir, "mem.db"), {
          tenancy: "multi-tenant",
        });
        stores.push(store);
        const ana = await store.put({
          ...PLACE,
          content: TEXT,
          tags: [],
          importance: 0.5,
        } as Parameters<MemoryStore["put"]>[0]);
        const sWith = await store.exportSnapshot({ ...admin } as never);
        if (shape === "repro A (delete, restore)")
          expect(await store.delete(ana.id, { ...admin } as never)).toBe(true);
        await store.restoreSnapshot(sWith as never, { ...admin } as never);
        const erasing =
          route === "org-a view"
            ? createTenantScopedMemoryStore(store as unknown as MemoryStore, { ...PLACE }, {
                tenancy: "multi-tenant",
              } as never)
            : administrator(store);
        const receipt = await verifiablyDeleteMemory(erasing, ana.id, FAST);
        const left = JSON.stringify(
          await store.listOperations({ allTenants: true } as never),
        ).includes(TEXT);
        rows.push(
          `${shape}\t${route}\tfound=${receipt.found}\tverified=${receipt.verified}\ttextLeft=${left}`,
        );
        expect(
          { verified: receipt.verified, left },
          "a false receipt: verified:true while Ana's text is in the log",
        ).not.toEqual({ verified: true, left: true });
      });
    }
});

// v3.8 (lead steer 3, review #18164 F1 = fi-security V2) on core SQLite: Bo (org-b) under X; a plain delete or a restore drops X; a restore of a
// snapshot holding org-a's Ana under X relands it; an administrator's erase of Ana leaves every one of Bo's rows BYTE-IDENTICAL (the holder the
// boundary ended is not proven), and the receipt is not verified:true over them.
describe("V2 on core SQLite (v3.8): a relanding restore after another holder's boundary opens none of that holder's rows", () => {
  for (const drop of ["plain delete", "restore drop"] as const) {
    it(`v2-sqlite RED [Bo org-b] [${drop}, then a restore of org-a Ana under X] [admin E1]: Bo's rows byte-identical`, {
      timeout: 60_000,
    }, async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38-v2-sqlite-"));
      dirs.push(dir);
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
      stores.push(store);
      const sEmpty = await store.exportSnapshot({ ...admin } as never);
      const bo = await store.put({
        ...PLACE,
        orgId: "org-b",
        content: `Bo ${TEXT}`,
        tags: [],
        importance: 0.5,
      } as Parameters<MemoryStore["put"]>[0]);
      if (drop === "plain delete")
        expect(await store.delete(bo.id, { ...admin } as never)).toBe(true);
      else await store.restoreSnapshot(sEmpty as never, { ...admin } as never);
      const other = new InMemoryMemoryStore({ tenancy: "multi-tenant" }),
        now = new Date().toISOString();
      await other.importPortableState({
        records: [
          {
            id: bo.id,
            ...PLACE,
            content: "Ana restored note",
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
      await store.restoreSnapshot(
        (await other.exportSnapshot({ ...admin } as never)) as never,
        { ...admin } as never,
      );
      const pre = (await store.listOperations({ allTenants: true } as never))
        .filter((op) => JSON.stringify(op).includes(`Bo ${TEXT}`))
        .map((op) => JSON.stringify(op));
      expect(pre.length, "fixture: Bo's rows hold Bo's text").toBeGreaterThan(0);
      const receipt = await verifiablyDeleteMemory(administrator(store), bo.id, FAST);
      const post = (await store.listOperations({ allTenants: true } as never)).map((op) =>
        JSON.stringify(op),
      );
      expect
        .soft(
          pre.filter((entry) => !post.includes(entry)).length,
          "the erase of org-a's Ana wrote Bo's rows",
        )
        .toBe(0);
      expect.soft(receipt.verified, "verified:true while Bo's rows hold Bo's text").toBe(false);
    });
  }
});
