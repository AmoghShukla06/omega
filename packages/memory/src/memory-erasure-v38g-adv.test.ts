import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8g writer G, item 5: adversarial cells on the new write paths of items 1 and 2 (fi-security 0537f419 V5; Q2: a cross-org or unproven-org
// write is P1). Each cell lands another holder's (org-b) snapshot copy of an erased id X through the memory-side import or restore scrub, and checks it
// is stored BYTE-IDENTICAL, while a copy in the erased record's own place is still scrubbed (REL parity): through a fresh file handle, after an erase
// through a tenant view and through the administrator, a restore of a restore, an import into a store that holds other records, and a restore or import
// that throws and is retried. Evidence class: deterministic fixtures through public entry points. No model, no network. Synthetic canaries only.

const ANA = "Ana ZZV38G_ADV_SYNTH_CANARY note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const X = "mem_zzv38g_adv_x";
const at = "2026-11-27T00:00:00.000Z";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Store = InMemoryMemoryStore | FileMemoryStore;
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
async function open(kind: "inmemory" | "file"): Promise<{ store: Store; handle: () => Store }> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" } as never);
    return { store, handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38g-adv-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    make = () => new FileMemoryStore(file, { tenancy: "multi-tenant" } as never);
  return { store: make(), handle: make };
}
const recordOf = (place: Record<string, unknown>) => ({
  id: X,
  ...place,
  content: ANA,
  tags: [],
  importance: 0.5,
  metadata: {},
  createdAt: at,
  updatedAt: at,
});
const foreign = recordOf({ orgId: "org-b", ...PLACE, ownerId: "owner-b" }),
  own = recordOf({ orgId: "org-a", ...PLACE });
const entryOf = (copy: Record<string, unknown>, id: string) => ({
  id,
  kind: "snapshot.create",
  createdAt: at,
  after: { records: [copy] },
});
async function erase(
  opened: { store: Store },
  via: "administrator" | "tenant view",
): Promise<void> {
  await opened.store.importPortableState(
    {
      records: [recordOf({ orgId: "org-a", ...PLACE })],
      blocks: [],
      links: [],
      operations: [],
    } as never,
    { ...admin } as never,
  );
  const caller =
    via === "tenant view"
      ? createTenantScopedMemoryStore(
          opened.store as MemoryStore,
          { ...PLACE, orgId: "org-a" } as never,
          { tenancy: "multi-tenant" } as never,
        )
      : administrator(opened.store as MemoryStore);
  expect(
    (await verifiablyDeleteMemory(caller, X, FAST)).verified,
    "fixture: Ana's erase is complete",
  ).toBe(true);
}
const log = async (handle: () => Store) =>
  JSON.stringify(await handle().listOperations({ allTenants: true } as never));
/** Every `after` the log holds for the entry `id`, its own and the copies `snapshot.restore` bundles hold, as JSON. */
async function copies(handle: () => Store, id: string): Promise<string[]> {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (
      (value as { id?: unknown }).id === id &&
      (value as { kind?: unknown }).kind === "snapshot.create"
    )
      found.push(JSON.stringify((value as { after?: unknown }).after));
    for (const child of Object.values(value)) visit(child);
  };
  visit(await handle().listOperations({ allTenants: true } as never));
  return found;
}
const FOREIGN = JSON.stringify({ records: [foreign] });

describe("v3.8g adversarial cells on the memory-side import and restore scrubs (v3.8g writer G item 5)", () => {
  for (const kind of ["inmemory", "file"] as const)
    for (const via of ["administrator", "tenant view"] as const) {
      it(`adv ${kind} [erase via ${via}] import into a store that holds other records: the org-b copy byte-identical, Ana's own copy scrubbed`, {
        timeout: 60_000,
      }, async () => {
        const opened = await open(kind);
        await erase(opened, via);
        await opened.store.put({
          orgId: "org-a",
          ...PLACE,
          sessionId: "session-c",
          content: "Cy keeps the ledger",
          tags: [],
          importance: 0.5,
        } as never);
        await opened.store.importPortableState(
          {
            records: [],
            blocks: [],
            links: [],
            operations: [entryOf(foreign, "memop_adv_foreign"), entryOf(own, "memop_adv_own")],
          } as never,
          { ...admin } as never,
        );
        expect
          .soft(await copies(opened.handle, "memop_adv_foreign"), "the org-b copy was written")
          .toEqual([FOREIGN]);
        expect
          .soft(
            (await copies(opened.handle, "memop_adv_own")).join("\n"),
            "Ana's own copy was left",
          )
          .not.toContain(ANA);
      });
    }
  it("adv file: a FRESH handle (no in-process place) imports the org-b copy byte-identical and scrubs Ana's own copy", {
    timeout: 60_000,
  }, async () => {
    const opened = await open("file");
    await erase(opened, "administrator");
    const fresh = opened.handle();
    await fresh.importPortableState(
      {
        records: [],
        blocks: [],
        links: [],
        operations: [entryOf(foreign, "memop_adv_foreign"), entryOf(own, "memop_adv_own")],
      } as never,
      { ...admin } as never,
    );
    expect
      .soft(await copies(opened.handle, "memop_adv_foreign"), "the org-b copy was written")
      .toEqual([FOREIGN]);
    expect
      .soft((await copies(opened.handle, "memop_adv_own")).join("\n"), "Ana's own copy was left")
      .not.toContain(ANA);
  });
  for (const kind of ["inmemory", "file"] as const) {
    it(`adv ${kind}: a restore of a restore keeps the org-b copy byte-identical in the log and in both snapshot.restore entries; the verify reads false`, {
      timeout: 60_000,
    }, async () => {
      const opened = await open(kind);
      await erase(opened, "administrator");
      const bundle = (await opened.store.exportSnapshot({ ...admin } as never)) as unknown as {
        operations: unknown[];
      };
      await opened.store.restoreSnapshot(
        {
          ...bundle,
          operations: [...bundle.operations, entryOf(foreign, "memop_adv_foreign")],
        } as never,
        { ...admin, replaceOperations: true, allowFingerprintMismatch: true } as never,
      );
      const handle = opened.handle();
      await handle.restoreSnapshot(await handle.exportSnapshot({ ...admin } as never), {
        ...admin,
        replaceOperations: true,
      } as never);
      const held = await copies(opened.handle, "memop_adv_foreign");
      expect
        .soft(held.length, "fixture: the log and both restore entries hold the entry")
        .toBeGreaterThanOrEqual(3);
      expect
        .soft(
          held.filter((json) => json !== FOREIGN),
          "a restore of a restore wrote the org-b copy",
        )
        .toEqual([]);
      expect
        .soft(
          (await verifiablyDeleteMemory(administrator(opened.handle() as MemoryStore), X, FAST))
            .verified,
        )
        .toBe(false);
    });
    it(`adv ${kind}: a restore that throws (expected-state conflict) and an import that throws (an id already held) write nothing; the retries land the org-b copy byte-identical`, {
      timeout: 60_000,
    }, async () => {
      const opened = await open(kind);
      await erase(opened, "administrator");
      const before = await log(opened.handle);
      const bundle = (await opened.store.exportSnapshot({ ...admin } as never)) as unknown as {
        operations: unknown[];
      };
      const crafted = {
        ...bundle,
        operations: [...bundle.operations, entryOf(foreign, "memop_adv_foreign")],
      };
      await expect(
        opened.store.restoreSnapshot(
          crafted as never,
          {
            ...admin,
            replaceOperations: true,
            allowFingerprintMismatch: true,
            expectedStateFingerprint: "0".repeat(64),
          } as never,
        ),
      ).rejects.toThrow();
      const held = await opened.store.put({
        orgId: "org-a",
        ...PLACE,
        sessionId: "session-h",
        content: "held",
        tags: [],
        importance: 0.5,
      } as never);
      const afterPut = await log(opened.handle);
      await expect(
        opened.store.importPortableState(
          {
            records: [{ ...own, id: held.id }],
            blocks: [],
            links: [],
            operations: [entryOf(foreign, "memop_adv_foreign_i")],
          } as never,
          { ...admin } as never,
        ),
      ).rejects.toThrow();
      expect.soft(await log(opened.handle), "the failed import wrote").toBe(afterPut);
      expect.soft(afterPut.startsWith(before.slice(0, -1)), "the failed restore wrote").toBe(true);
      await opened.store.importPortableState(
        {
          records: [],
          blocks: [],
          links: [],
          operations: [entryOf(foreign, "memop_adv_foreign_i")],
        } as never,
        { ...admin } as never,
      );
      await opened.store.restoreSnapshot(
        crafted as never,
        { ...admin, replaceOperations: true, allowFingerprintMismatch: true } as never,
      );
      expect
        .soft(
          (await copies(opened.handle, "memop_adv_foreign")).filter((json) => json !== FOREIGN),
          "the retried restore wrote the org-b copy",
        )
        .toEqual([]);
      expect
        .soft(
          (await copies(opened.handle, "memop_adv_foreign_i")).filter((json) => json !== FOREIGN),
          "the retried import wrote the org-b copy",
        )
        .toEqual([]);
    });
  }
});
