import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryOperation, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8b V5 and T2 on SQLite (fi-security delta read 0537f419). Evidence class: deterministic fixtures through public entry points
// (SqliteMemoryStore put/delete/exportSnapshot/restoreSnapshot/listOperations, verifiablyDeleteMemory) plus direct database edits that stand
// for a crafted import (SqliteMemoryStore has no importPortableState). No model, no network. Synthetic canary only.
//
// V5: Bo holds TEXT under id X; an export/restore round trip logs a `snapshot.restore` row whose bundle holds Bo's sealed copy; an
// administrator plain-deletes Bo; Ana's org-a record is moved under X in the database. An administrator erase of X must leave Bo's
// snapshot-held copy BYTE-IDENTICAL and read verified:false. cross-org: org-b YES; unproven org YES; same org, other owner NO.
// Control: a round trip of Ana's own record is scrubbed and verifies true (REL parity).
// T2: two records of one place, one round trip; erasing the first must not make the second's erase read verified:false.

const TEXT = "Ana ZZV38B_SQLITE_V5_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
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
async function open(): Promise<SqliteMemoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38b-v5-sqlite-"));
  dirs.push(dir);
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
  stores.push(store);
  return store;
}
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
const dbOf = (store: SqliteMemoryStore) =>
  (
    store as unknown as {
      db: {
        prepare(sql: string): {
          run(...args: unknown[]): unknown;
          all(...args: unknown[]): unknown[];
        };
      };
    }
  ).db;
async function roundTrip(store: SqliteMemoryStore): Promise<void> {
  const bundle = await store.exportSnapshot({ ...admin } as never);
  await store.restoreSnapshot(bundle as never, { ...admin } as never);
}
/** Every object at any depth of the log's `snapshot.*` entries that names `id` by `id` and holds owner-b, as JSON. */
function foreignCopies(operations: readonly MemoryOperation[], id: string): string[] {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    if (object.id === id && object.ownerId === "owner-b") found.push(JSON.stringify(object));
    Object.values(object).forEach(walk);
  };
  for (const op of operations) if (op.kind.startsWith("snapshot.")) walk(op);
  return found;
}
const CELLS = [
  {
    label: "org-b sealed copy",
    crossOrg: "yes",
    bo: { orgId: "org-b", ownerId: "owner-b" },
    stripOrg: false,
  },
  {
    label: "unproven-org copy (no org, multi-tenant)",
    crossOrg: "yes",
    bo: { orgId: "org-b", ownerId: "owner-b" },
    stripOrg: true,
  },
  {
    label: "other-owner copy (org-a, owner-b)",
    crossOrg: "no",
    bo: { orgId: "org-a", ownerId: "owner-b" },
    stripOrg: false,
  },
] as const;

describe("V5 sqlite: an erase leaves another holder's snapshot-held copy of the erased id byte-identical and verified:false", () => {
  for (const cell of CELLS) {
    it(`v5 sqlite RED [${cell.label}] (cross-org: ${cell.crossOrg}): the copy stays byte-identical, the receipt is verified:false`, {
      timeout: 60_000,
    }, async () => {
      const store = await open();
      const held = await store.put({
        ...PLACE,
        ...cell.bo,
        content: TEXT,
        tags: ["ZZV38B_V5_TAG"],
        importance: 0.5,
      } as Parameters<MemoryStore["put"]>[0]);
      await roundTrip(store);
      if (cell.stripOrg) {
        // the restore row's sealed copy names no organization (a row a single-org handle or an older release wrote)
        for (const row of dbOf(store)
          .prepare(
            "SELECT id, after_json FROM omega_memory_operations WHERE kind = 'snapshot.restore'",
          )
          .all() as { id: string; after_json: string | null }[]) {
          if (row.after_json !== null)
            dbOf(store)
              .prepare("UPDATE omega_memory_operations SET after_json = ? WHERE id = ?")
              .run(
                row.after_json
                  .split('"orgId":"org-b",')
                  .join("")
                  .split(',"orgId":"org-b"')
                  .join(""),
                row.id,
              );
        }
      }
      expect(
        await store.delete(held.id, { ...admin }),
        "fixture: the administrator's plain delete of Bo",
      ).toBe(true);
      const ana = await store.put({
        ...PLACE,
        content: TEXT,
        tags: ["ZZV38B_V5_TAG"],
        importance: 0.5,
      } as Parameters<MemoryStore["put"]>[0]);
      dbOf(store)
        .prepare(
          "UPDATE omega_memory SET id = ?, record_json = CASE WHEN record_json IS NULL THEN NULL ELSE replace(record_json, ?, ?) END WHERE id = ?",
        )
        .run(held.id, ana.id, held.id, ana.id);
      expect(
        (await store.list(undefined, { allTenants: true })).find((record) => record.id === held.id)
          ?.ownerId,
        "fixture: X is Ana's",
      ).toBe("owner-a");
      const log = async () => store.listOperations({ allTenants: true } as never);
      const before = foreignCopies(await log(), held.id);
      expect(before.length, "fixture: a snapshot row holds Bo's copy").toBeGreaterThan(0);
      if (cell.stripOrg)
        expect(before.join("\n"), "fixture: Bo's copy names no organization").not.toContain(
          "org-b",
        );
      const receipt = await verifiablyDeleteMemory(administrator(store), held.id, {
        verifyAttempts: 1,
      });
      const after = foreignCopies(await log(), held.id);
      expect
        .soft(after, "Bo's snapshot-held copy was rewritten by the org-a erase")
        .toEqual(before);
      expect.soft(receipt.verified, "verified:true while Bo's copy holds the text").toBe(false);
    });
  }
  it("v5 sqlite control [same-place copy]: a round trip of Ana's own record is scrubbed and verifies true (REL parity)", {
    timeout: 60_000,
  }, async () => {
    const store = await open();
    const ana = await store.put({
      ...PLACE,
      content: TEXT,
      tags: ["ZZV38B_V5_TAG"],
      importance: 0.5,
    } as Parameters<MemoryStore["put"]>[0]);
    await roundTrip(store);
    expect(
      JSON.stringify(await store.listOperations({ allTenants: true } as never)),
      "fixture: a snapshot row holds Ana's copy",
    ).toContain(TEXT);
    const receipt = await verifiablyDeleteMemory(administrator(store), ana.id, {
      verifyAttempts: 1,
    });
    expect(
      JSON.stringify(await store.listOperations({ allTenants: true } as never)),
      "Ana's own snapshot-held copy was left",
    ).not.toContain(TEXT);
    expect(receipt.verified).toBe(true);
  });
});

describe("T2 sqlite: one erase does not make a later erase of an earlier-logged record read verified:false (log order)", () => {
  it("t2 RED: two records of one place, one export/restore round trip, erase the first then the second: both verify true", {
    timeout: 60_000,
  }, async () => {
    const store = await open();
    const first = await store.put({
      ...PLACE,
      content: `${TEXT} first`,
      tags: [],
      importance: 0.5,
    } as Parameters<MemoryStore["put"]>[0]);
    const second = await store.put({
      ...PLACE,
      content: `${TEXT} second`,
      tags: [],
      importance: 0.5,
    } as Parameters<MemoryStore["put"]>[0]);
    await roundTrip(store);
    const one = await verifiablyDeleteMemory(administrator(store), first.id, { verifyAttempts: 1 });
    const two = await verifiablyDeleteMemory(administrator(store), second.id, {
      verifyAttempts: 1,
    });
    expect
      .soft(
        JSON.stringify(await store.listOperations({ allTenants: true } as never)),
        "a canary is left in the log",
      )
      .not.toContain(TEXT);
    expect({ first: one.verified, second: two.verified }).toEqual({ first: true, second: true });
  });
});

describe("F4 sqlite (review #18164, lead steer): default store, put Ana, put Bo, export, restore, erase Bo, erase Ana: Ana's text is scrubbed and verified:true", () => {
  it("f4 RED: the second erase reads verified:true and leaves no text of Ana (REL and V36 parity)", {
    timeout: 60_000,
  }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38b-f4-sqlite-"));
    dirs.push(dir);
    const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
    stores.push(store);
    const ana = await store.put({
      scope: "user",
      ownerId: "ana",
      content: "Ana ZZV38B_F4_SYNTH_CANARY keeps refunds by card",
      tags: [],
      importance: 0.5,
    });
    const bo = await store.put({
      scope: "user",
      ownerId: "bo",
      content: "Bo keeps a plain note",
      tags: [],
      importance: 0.5,
    });
    await store.restoreSnapshot(await store.exportSnapshot());
    const first = await verifiablyDeleteMemory(store, bo.id, { verifyAttempts: 1 });
    const second = await verifiablyDeleteMemory(store, ana.id, { verifyAttempts: 1 });
    expect
      .soft(JSON.stringify(await store.listOperations()), "Ana's text is left in the log")
      .not.toContain("ZZV38B_F4_SYNTH_CANARY");
    expect({ bo: first.verified, ana: second.verified }).toEqual({ bo: true, ana: true });
  });
});
