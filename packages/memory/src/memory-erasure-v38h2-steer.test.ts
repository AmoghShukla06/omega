import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8 writer H2, LEAD STEER item (2) (fi-security record OMEGA-MEMORY-OME69-WRITER-G-038770CC-F4-VIEW-AND-UNKEYED-IMPORT-RULINGS, sealed
// 2026-11-27T21:25:17Z; b1w-V1 class, P2): an org-b copy of erased text imported AFTER the erase. Evidence class: deterministic fixtures through public
// entry points (put, importPortableState, createTenantScopedMemoryStore, verifiablyDeleteMemory). No model, no network. Synthetic canaries only.
// (i) A copy that lands IN THE ERASED PLACE (the erased id) is counted held without comparing: a later verify reads verified:false on every store kind.
// (ii) A copy under ANOTHER id: a store with a key detects it (verified:false); a store without a key does not, as the docs' known-limit line states
// ("On a memory store without a key, a copy of erased text that another organization imports later under a different record is not detected by the
// erase check; stores with a key detect it."); those cells are pinned to that documented behaviour.

const ANA = "Ana ZZV38H2_STEER_SYNTH_CANARY note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const at = "2026-11-27T00:00:00.000Z";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-plain" | "file-keyed";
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
async function open(kind: Kind): Promise<() => Store> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" } as never);
    return () => store;
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h2-steer-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return () =>
    new FileMemoryStore(file, {
      tenancy: "multi-tenant",
      ...(kind === "file-plain" ? { encryption: false } : {}),
    } as never);
}
const foreignOf = (id: string) => ({
  id,
  orgId: "org-b",
  ...PLACE,
  ownerId: "owner-b",
  content: ANA,
  tags: [],
  importance: 0.5,
  metadata: {},
  createdAt: at,
  updatedAt: at,
});
async function erasedThenImported(
  kind: Kind,
  via: "administrator" | "tenant view",
  landing: "same id" | "another id",
): Promise<boolean> {
  const handle = await open(kind);
  const ana = await handle().put({
    orgId: "org-a",
    ...PLACE,
    content: ANA,
    tags: [],
    importance: 0.5,
  } as never);
  const caller = () =>
    via === "tenant view"
      ? createTenantScopedMemoryStore(
          handle() as MemoryStore,
          { ...PLACE, orgId: "org-a" } as never,
          { tenancy: "multi-tenant" } as never,
        )
      : administrator(handle() as MemoryStore);
  expect(
    (await verifiablyDeleteMemory(caller(), ana.id, FAST)).verified,
    "fixture: Ana's erase is complete",
  ).toBe(true);
  if (landing === "same id")
    await handle().importPortableState(
      {
        records: [],
        blocks: [],
        links: [],
        operations: [
          {
            id: "memop_h2_steer_copy",
            kind: "snapshot.create",
            createdAt: at,
            after: { records: [foreignOf(ana.id)] },
          },
        ],
      } as never,
      { ...admin } as never,
    );
  else
    await handle().importPortableState(
      {
        records: [foreignOf("mem_h2_steer_other")],
        blocks: [],
        links: [],
        operations: [],
      } as never,
      { ...admin } as never,
    );
  expect(
    JSON.stringify(await handle().listOperations({ allTenants: true } as never)) +
      JSON.stringify(await handle().list(undefined, { allTenants: true } as never)),
    "fixture: the org-b copy landed",
  ).toContain(ANA);
  return (await verifiablyDeleteMemory(caller(), ana.id, FAST)).verified;
}

describe("LEAD STEER (2)(i) (v3.8 H2): an org-b copy of the erased id imported after the erase is counted held without comparing", () => {
  for (const kind of ["inmemory", "file-plain", "file-keyed"] as const)
    for (const via of ["administrator", "tenant view"] as const) {
      it(`steer2i RED [${kind}] [${via}]: a later verify reads verified:false`, {
        timeout: 60_000,
      }, async () => {
        expect(await erasedThenImported(kind, via, "same id")).toBe(false);
      });
    }
});

describe("LEAD STEER (2)(ii) (v3.8 H2): an org-b copy under another id imported after the erase", () => {
  // moved cell (fi-security ruling 2026-11-30, item 1, quoted: "erasureKeyedCopyHeld counts a keyed copy only in records the erasure
  // could own: same owner; ownerless records in the same workspace or session; and any record, whatever its owner, whose provenance links to
  // one of the subject's records ... Independent identical text in another owner's record with no provenance link to the subject does not
  // hold the receipt."). The org-b copy under another id is owner-b's own record with no provenance link, so the keyed store does not count it
  // (it read verified:false). Paired RED: memory-erasure-copy-scope.test.ts "(a) RED: another organization's identical text, no
  // provenance link, does not hold the receipt either".
  it("steer2ii moved [file-keyed] [administrator]: another owner's copy with no provenance link does not hold the receipt (verified:true)", {
    timeout: 60_000,
  }, async () => {
    expect(await erasedThenImported("file-keyed", "administrator", "another id")).toBe(true);
  });
  for (const kind of ["inmemory", "file-plain"] as const) {
    it(`steer2ii pinned [${kind}] [administrator]: a store without a key does not detect it, as the docs' known-limit line states (verified:true)`, {
      timeout: 60_000,
    }, async () => {
      expect(await erasedThenImported(kind, "administrator", "another id")).toBe(true);
    });
  }
});
