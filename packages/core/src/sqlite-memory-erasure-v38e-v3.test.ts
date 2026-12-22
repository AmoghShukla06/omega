import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8e (writer E; fi-security 0537f419 V3, lead steer on f3235d83 ruling 1) on core SQLite, which shares the erase guard: an erased id with no
// place (no live record, no place the store holds) is unattributable: its own rows are counted and never written, and the receipt reads verified:false.
// Evidence class: deterministic fixtures through public entry points (SqliteMemoryStore put/delete/redactMemoryOperations/
// recordErasedIds/exportSnapshot/restoreSnapshot/listOperations, verifiablyDeleteMemory). No model, no network. Synthetic canaries only.

const ATEXT = "Ana ZZV38E_V3_SQLITE_SYNTH_ORGA note";
const BTEXT = "Bo ZZV38E_V3_SQLITE_SYNTH_CANARY private note";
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
async function openStore(tenancy: "multi-tenant" | "single-org"): Promise<SqliteMemoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38e-v3-sqlite-"));
  dirs.push(dir);
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy });
  stores.push(store);
  return store;
}
const ops = async (store: SqliteMemoryStore) =>
  (await store.listOperations({ allTenants: true } as never)).map((op) => JSON.stringify(op));
const ROUTES = [
  "plain delete + redactMemoryOperations",
  "plain delete + recordErasedIds",
  "plain delete + restore carries the id",
] as const; // SqliteMemoryStore offers no importPortableState: recordErasedIds is its import of erased ids

describe("V3 in the erase guard on core SQLite (v3.8e, 0537f419 V3): an unplaced id's own rows are counted and never written", () => {
  for (const holder of ["org-b", "unproven (no organization, single-org store)"] as const)
    for (const route of ROUTES)
      for (const erase of ["redactMemoryOperations", "verifiablyDeleteMemory"] as const) {
        // The restore route was OPEN on writer E's branch (SqliteMemoryStore.restoreSnapshot scrubbed the rows of every erased id its bundle lists without the
        // erase guard); the v3.8 fold sends that scrub through the one guard (lead steer on t51231), so the cells run here.
        it(`v3e-sqlite RED [Bo ${holder}] [${route}] [${erase}]: Bo's rows byte-identical${erase === "verifiablyDeleteMemory" ? ", verified:false" : ""}`, {
          timeout: 60_000,
        }, async () => {
          const store = await openStore(holder === "org-b" ? "multi-tenant" : "single-org");
          const bo = await store.put({
            ...(holder === "org-b" ? { orgId: "org-b" } : {}),
            ...PLACE,
            content: BTEXT,
            tags: [],
            importance: 0.5,
          } as Parameters<MemoryStore["put"]>[0]);
          expect(await store.delete(bo.id, { ...admin } as never)).toBe(true);
          const pre = (await ops(store)).filter((entry) => entry.includes(BTEXT)); // before the route's step: a restore that writes Bo's rows itself fails the cell too
          if (route === "plain delete + recordErasedIds") await store.recordErasedIds([bo.id]);
          if (route === "plain delete + restore carries the id") {
            const bundle = (await store.exportSnapshot({ ...admin } as never)) as unknown as Record<
              string,
              unknown
            >;
            await store.restoreSnapshot(
              { ...bundle, erasedIds: [bo.id] } as never,
              { ...admin, allowFingerprintMismatch: true } as never,
            );
          } // an administrator restores a bundle whose erased list names the id
          expect(pre.length, "fixture: Bo's own rows hold Bo's text").toBeGreaterThanOrEqual(1);
          let verified: boolean | undefined;
          if (erase === "redactMemoryOperations")
            await store.redactMemoryOperations(bo.id, { ...admin } as never);
          else
            verified = (await verifiablyDeleteMemory(administrator(store), bo.id, FAST)).verified;
          const post = await ops(store);
          if (holder !== "org-b") {
            // v3.8 H3/H4: fi-security f3235d83 #1 (allowed refinement) + 28d5a8be + 3a107e45 Q2 + 57657cd9 R2: a single-org-configured SQLite store with no organization anywhere (the gate passes: "unproven" names the org-less records, which the single-org gate matches) places Bo's id from his OWN newest store-written record.delete (before: session scope, bound id session-a, owner-a; not import-marked; no newer delete; the erase's own content-free delete never places, item 2): written, verified:true. Conditions 1-4 and the SQLite paired negatives: sqlite-memory-erasure-v38h4-r2.test.ts
            expect
              .soft(
                post.filter((entry) => entry.includes(BTEXT)).length,
                "Bo's text left after an own-delete-placed erase",
              )
              .toBe(0);
            if (erase === "verifiablyDeleteMemory")
              expect.soft(verified, "an own-delete-placed erase").toBe(true);
            return;
          }
          expect
            .soft(
              pre.filter((entry) => !post.includes(entry)).length,
              "the guard wrote an unplaced id's own rows",
            )
            .toBe(0);
          if (erase === "verifiablyDeleteMemory")
            expect.soft(verified, "verified:true while Bo's rows hold Bo's text").toBe(false);
        });
      }
  for (const tenancy of ["multi-tenant", "single-org"] as const) {
    it(`v3e-sqlite control [${tenancy}]: Ana live (placed); erase Ana: her own rows scrubbed, verified:true (REL parity)`, {
      timeout: 60_000,
    }, async () => {
      const store = await openStore(tenancy);
      const ana = await store.put({
        ...(tenancy === "multi-tenant" ? { orgId: "org-a" } : {}),
        ...PLACE,
        content: ATEXT,
        tags: [],
        importance: 0.5,
      } as Parameters<MemoryStore["put"]>[0]);
      expect(
        (await ops(store)).filter((entry) => entry.includes(ATEXT)).length,
        "fixture: Ana's rows hold her text",
      ).toBeGreaterThanOrEqual(1);
      const receipt = await verifiablyDeleteMemory(administrator(store), ana.id, FAST);
      expect
        .soft(
          (await ops(store)).filter((entry) => entry.includes(ATEXT)).length,
          "a placed id's own rows were left",
        )
        .toBe(0);
      expect.soft(receipt.verified, "a placed id's erase does not verify").toBe(true);
    });
  }
});
