import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryOperation, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.7 item 7 (b2wn1-sqlite-own-history; fi-security rulings on v3.6, lead steer). Evidence class: deterministic fixtures through public
// entry points (SqliteMemoryStore put/update/delete/importPortableState/listOperations, verifiablyDeleteMemory). No model, no network. Synthetic canary.
//
// The erased id's OWN rows of another holder: Bo (another organization, or the same organization and another owner) holds TEXT under id X; an
// administrator updates and plain-deletes Bo (no redaction), so Bo's rows keep TEXT; a put relands X as Ana's (org-a, owner-a)
// with the same TEXT; an administrator erase of X must leave every one of Bo's rows BYTE-IDENTICAL (they belong to another holder of the id: the
// guard runs on the erased id's own rows too) and the receipt is not verified:true while they hold the text.
// cross-org: the org-b cell is cross-org YES; the same-org other-owner cell is cross-org NO.

const TEXT = "Bo ZZV37_SQLITE_OWN_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const PLACE = {
  scope: "session" as const,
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

describe("b2wn1-sqlite-own-history: an erase of a relanded id leaves the id's older rows of another holder byte-identical", () => {
  for (const [label, bo, crossOrg] of [
    ["Bo org-b, owner-b", { orgId: "org-b", ownerId: "owner-b" }, "yes"],
    ["Bo org-a, owner-b (same org, other owner)", { orgId: "org-a", ownerId: "owner-b" }, "no"],
  ] as const) {
    it(`sqlite-own RED [${label}] (cross-org: ${crossOrg}): Bo's rows stay byte-identical and the receipt is not verified:true over them`, {
      timeout: 60_000,
    }, async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-ome69v37-own-sqlite-"));
      dirs.push(dir);
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
      stores.push(store);
      const held = await store.put({
        ...bo,
        ...PLACE,
        content: TEXT,
        tags: [],
        importance: 0.5,
      } as Parameters<MemoryStore["put"]>[0]);
      expect(
        await store.delete(held.id, { ...admin }),
        "fixture: the admin plain delete of Bo",
      ).toBe(true);
      const pre = (await store.listOperations({ allTenants: true } as never)).filter(
        (op: MemoryOperation) => op.memoryId === held.id,
      );
      expect(JSON.stringify(pre), "fixture: Bo's rows hold the text").toContain(TEXT);
      // An administrator's import lands Ana's org-a record under X and logs nothing (the database row is moved under X directly, as a crafted import would).
      const ana = await store.put({
        orgId: "org-a",
        ownerId: "owner-a",
        ...PLACE,
        content: TEXT,
        tags: [],
        importance: 0.5,
      } as Parameters<MemoryStore["put"]>[0]);
      const db = (
        store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }
      ).db;
      db.prepare(
        "UPDATE omega_memory SET id = ?, record_json = CASE WHEN record_json IS NULL THEN NULL ELSE replace(record_json, ?, ?) END WHERE id = ?",
      ).run(held.id, ana.id, held.id, ana.id);
      expect(
        (await store.list(undefined, { allTenants: true })).find((record) => record.id === held.id)
          ?.orgId,
        "fixture: X is relanded as Ana's",
      ).toBe("org-a");
      const ids = new Set(pre.map((op: MemoryOperation) => op.id)),
        rows = async () =>
          (await store.listOperations({ allTenants: true } as never))
            .filter((op: MemoryOperation) => ids.has(op.id))
            .map((op: MemoryOperation) => JSON.stringify(op));
      const before = await rows();
      const receipt = await verifiablyDeleteMemory(administrator(store), held.id, {
        verifyAttempts: 1,
      });
      const after = await rows();
      before.forEach((row, index) =>
        expect.soft(after[index], "Bo's row was rewritten by the org-a erase").toBe(row),
      );
      expect
        .soft(
          { verified: receipt.verified, residual: after.some((row) => row.includes(TEXT)) },
          "verified:true while Bo's rows hold the text",
        )
        .not.toEqual({ verified: true, residual: true });
    });
  }
});
