import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";

// v3.8e item 3 (writer E's adversarial routes on 0537f419 V3): other ways to get an unplaced id's own entries written. Evidence class: deterministic
// fixtures through public entry points (put, delete, redactMemoryOperations, list/listOperations then importPortableState into an empty store, recordErasedIds,
// a fresh FileMemoryStore handle, a tenant view, verifiablyDeleteMemory). No model, no network. Synthetic canaries only.

const ATEXT = "Ana ZZV38E_ROUTES_SYNTH_ORGA note";
const BTEXT = "Bo ZZV38E_ROUTES_SYNTH_CANARY private note";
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
const textOps = async (store: MemoryStore, text: string) =>
  (await store.listOperations!({ allTenants: true } as never))
    .map((op) => JSON.stringify(op))
    .filter((entry) => entry.includes(text));
async function fileAt(plain: boolean): Promise<() => FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38e-routes-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return () =>
    new FileMemoryStore(file, {
      tenancy: "multi-tenant",
      ...(plain ? { encryption: false } : {}),
    } as never);
}

describe("V3 routes (v3.8e item 3): an unplaced id's own entries are written by no other route", () => {
  for (const plain of [false, true]) {
    it(`route [file-${plain ? "plain" : "keyed"}] [fresh handle]: Bo (org-b) plain-deleted on one handle; a fresh handle's redaction and erase leave Bo's entries, verified:false`, async () => {
      const handle = await fileAt(plain),
        first = handle();
      const bo = await first.put({
        orgId: "org-b",
        ...PLACE,
        content: BTEXT,
        tags: [],
        importance: 0.5,
      } as never);
      expect(await first.delete(bo.id, { ...admin } as never)).toBe(true);
      const pre = await textOps(handle() as MemoryStore, BTEXT);
      expect(pre.length).toBeGreaterThan(0);
      expect(await handle().redactMemoryOperations(bo.id, { ...admin } as never)).toBe(0);
      const receipt = await verifiablyDeleteMemory(
        administrator(handle() as MemoryStore),
        bo.id,
        FAST,
      );
      const post = await textOps(handle() as MemoryStore, BTEXT);
      expect.soft(post, "a fresh handle wrote an unplaced id's own entries").toEqual(pre);
      expect.soft(receipt.verified).toBe(false);
    });
    it(`route [file-${plain ? "plain" : "keyed"}] [crash then retry, control]: Ana (org-a) erased by delete (place noted), redaction skipped; a fresh handle's erase scrubs her entries and verifies`, async () => {
      const handle = await fileAt(plain),
        first = handle();
      const ana = await first.put({
        orgId: "org-a",
        ...PLACE,
        content: ATEXT,
        tags: [],
        importance: 0.5,
      } as never);
      expect(await first.delete(ana.id, { ...admin, redactContent: true } as never)).toBe(true); // the crash: the delete published the erased id and its place; no redaction ran
      expect(
        (await textOps(handle() as MemoryStore, ATEXT)).length,
        "fixture: Ana's put still holds her text",
      ).toBeGreaterThan(0);
      const receipt = await verifiablyDeleteMemory(
        administrator(handle() as MemoryStore),
        ana.id,
        FAST,
      );
      expect
        .soft(
          await textOps(handle() as MemoryStore, ATEXT),
          "a placed id's retry left its own entries",
        )
        .toEqual([]);
      expect.soft(receipt.verified).toBe(true);
    });
    it(`route [file-${plain ? "plain" : "keyed"}] [recordErasedIds]: Bo (org-b) plain-deleted, then listed: the erase leaves Bo's entries, verified:false`, async () => {
      const handle = await fileAt(plain),
        store = handle();
      const bo = await store.put({
        orgId: "org-b",
        ...PLACE,
        content: BTEXT,
        tags: [],
        importance: 0.5,
      } as never);
      expect(await store.delete(bo.id, { ...admin } as never)).toBe(true);
      const pre = await textOps(store as MemoryStore, BTEXT);
      await (
        handle() as unknown as { recordErasedIds(ids: readonly string[]): Promise<void> }
      ).recordErasedIds([bo.id]);
      const receipt = await verifiablyDeleteMemory(
        administrator(handle() as MemoryStore),
        bo.id,
        FAST,
      );
      await handle().put({
        orgId: "org-a",
        ...PLACE,
        sessionId: "session-z",
        content: "unrelated",
        tags: [],
        importance: 0.5,
      } as never);
      expect.soft(await textOps(handle() as MemoryStore, BTEXT)).toEqual(pre);
      expect.soft(receipt.verified).toBe(false);
    });
  }
  for (const via of ["org-b tenant view", "org-a tenant view", "administrator"] as const) {
    it(`route [inmemory] [${via}]: Bo (org-b) plain-deleted; redactMemoryOperations through the ${via} writes none of Bo's entries`, async () => {
      const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
      const bo = await store.put({
        orgId: "org-b",
        ...PLACE,
        content: BTEXT,
        tags: [],
        importance: 0.5,
      } as never);
      expect(await store.delete(bo.id, { ...admin } as never)).toBe(true);
      const pre = await textOps(store as MemoryStore, BTEXT);
      const caller: MemoryStore =
        via === "administrator"
          ? administrator(store as MemoryStore)
          : createTenantScopedMemoryStore(
              store as MemoryStore,
              { ...PLACE, orgId: via === "org-b tenant view" ? "org-b" : "org-a" },
              { tenancy: "multi-tenant" } as never,
            );
      await (
        caller as unknown as {
          redactMemoryOperations(id: string, options?: unknown): Promise<number>;
        }
      )
        .redactMemoryOperations(bo.id, { ...admin })
        .catch(() => 0);
      const receipt = await verifiablyDeleteMemory(caller, bo.id, FAST).catch(() => undefined);
      expect.soft(await textOps(store as MemoryStore, BTEXT)).toEqual(pre);
      expect.soft(receipt?.verified ?? false).toBe(false);
    });
  }
  it("route [inmemory] [import into an empty store, the fresh-handle pattern]: Bo (org-b) plain-deleted; a store built from the exported state writes none of Bo's entries", async () => {
    const old = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const bo = await old.put({
      orgId: "org-b",
      ...PLACE,
      content: BTEXT,
      tags: [],
      importance: 0.5,
    } as never);
    expect(await old.delete(bo.id, { ...admin } as never)).toBe(true);
    const fresh = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    await fresh.importPortableState({
      records: await old.list(undefined, { allTenants: true } as never),
      blocks: [],
      links: [],
      operations: await old.listOperations({ allTenants: true } as never),
    } as never);
    const pre = await textOps(fresh as MemoryStore, BTEXT);
    expect(pre.length, "fixture: the fresh store holds Bo's entries").toBeGreaterThan(0);
    expect(await fresh.redactMemoryOperations(bo.id, { ...admin } as never)).toBe(0);
    const receipt = await verifiablyDeleteMemory(administrator(fresh as MemoryStore), bo.id, FAST);
    expect.soft(await textOps(fresh as MemoryStore, BTEXT)).toEqual(pre);
    expect.soft(receipt.verified).toBe(false);
  });
});
