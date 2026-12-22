import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8g writer G, item 4 (fi-security f3235d83 ruling 4, F4 verify side, P2 EXISTING; b51ce44b b1w-V1 precedent: the store handle and a tenant view alike).
// The fold made the store handle's verify count another record's held entry in the erased place that quotes the erased text (memory-erasure-v38-fold-f4v).
// Here the same erase runs through a TENANT VIEW of the erased record's own tenant: Ana (org-a) is erased; R2, in Ana's scope with an unproven organization
// (none, or ""), holds a crafted log entry quoting Ana's text. The entry is left byte-identical (it is not written) and the view's receipt must read
// verified:false. Control: the same entry quoting none of Ana's text keeps verified:true, through the view and the store handle.
// Evidence class: deterministic fixtures through public entry points (put, a crafted document entry as an administrator's import of a crafted log would leave,
// createTenantScopedMemoryStore, verifiablyDeleteMemory). No model, no network. Synthetic canaries only.

const TEXT = "ZZV38G_F4VIEW_SYNTH_CANARY private note";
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
type Kind = "file" | "inmemory";
/** A multi-tenant store holding Ana (org-a, put) and R2 (`r2Org`; landed by an administrator's import), and a crafted entry of R2's that quotes Ana's text (or not). */
async function seeded(
  kind: Kind,
  r2Org: string | undefined,
  quotes: boolean,
): Promise<{ handle: () => MemoryStore; anaId: string; crafted: Record<string, unknown> }> {
  const at = "2026-11-27T00:00:00.000Z",
    r2 = {
      id: "mem_zzv38g_f4view_r2",
      ...(r2Org === undefined ? {} : { orgId: r2Org }),
      ...PLACE,
      content: "R2 own note",
      tags: [],
      importance: 0.5,
      metadata: {},
      createdAt: at,
      updatedAt: at,
    };
  const crafted = {
    id: "memop_crafted_v38g_f4view",
    kind: "record.update",
    createdAt: at,
    memoryId: r2.id,
    before: { ...r2, content: quotes ? `R2 quotes Ana ${TEXT}` : "R2 quotes nothing of Ana" },
    after: { ...r2 },
  };
  let make: () => InMemoryMemoryStore | FileMemoryStore,
    at2 = "";
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" } as never);
    make = () => store;
  } else {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38g-f4view-"));
    dirs.push(dir);
    at2 = path.join(dir, "memory.json");
    make = () => new FileMemoryStore(at2, { tenancy: "multi-tenant", encryption: false } as never);
  }
  const writer = make();
  const ana = await writer.put({
    orgId: "org-a",
    ...PLACE,
    content: `Ana ${TEXT}`,
    tags: [],
    importance: 0.5,
  } as never);
  await writer.importPortableState(
    { records: [r2], blocks: [], links: [], operations: [] } as never,
    { ...admin } as never,
  );
  if (kind === "inmemory")
    (writer as unknown as { operations: unknown[] }).operations.push(crafted);
  else {
    const doc = JSON.parse(await readFile(at2, "utf8")) as { operations: unknown[] };
    doc.operations.push(crafted);
    await writeFile(at2, JSON.stringify(doc));
  }
  return { handle: () => make() as MemoryStore, anaId: ana.id, crafted };
}

describe("F4 verify side through a tenant view (v3.8g writer G item 4, f3235d83 ruling 4, b1w-V1 precedent)", () => {
  for (const kind of ["file", "inmemory"] as const)
    for (const [label, r2Org] of [
      ["R2 with no orgId", undefined],
      ['R2 with orgId ""', ""],
    ] as const)
      for (const quotes of [true, false] as const)
        for (const via of ["tenant view", "store handle"] as const) {
          // v3.8 H2 (LEAD STEER (1), fi-security ruling sealed 2026-11-27T21:25:17Z, option (a)): through a view every held unknown-org entry in the erased place
          // is counted as held WITHOUT comparing (C2, 2ae5774b Q5: no plaintext compare through a view). The 4 view RED cells run again; the view's no-text controls
          // read verified:false, which the ruling accepts as the fail-closed direction. The store-handle cells are unchanged.
          it(`f4view ${quotes ? "RED" : "control"} ${kind} [${label}] [${via}]: the held entry ${quotes ? "quotes the erased text: verified:false" : "holds none of the erased text: verified:true"}, the entry byte-identical`, {
            timeout: 60_000,
          }, async () => {
            const { handle, anaId, crafted } = await seeded(kind, r2Org, quotes);
            const store = handle();
            const caller =
              via === "tenant view"
                ? createTenantScopedMemoryStore(
                    store,
                    { ...PLACE, orgId: "org-a" } as never,
                    { tenancy: "multi-tenant" } as never,
                  )
                : administrator(store);
            const receipt = await verifiablyDeleteMemory(caller, anaId, FAST);
            expect.soft(receipt.deleted, "fixture: the erase deleted Ana").toBe(true);
            const after = (await handle().listOperations({ allTenants: true } as never)).find(
              (op) => op.id === crafted["id"],
            );
            expect
              .soft(JSON.stringify(after), "R2's entry was written")
              .toBe(JSON.stringify(crafted));
            expect
              .soft(
                receipt.verified,
                quotes
                  ? "verified:true while a held entry quotes the erased text"
                  : "a held entry with none of the erased text does not verify",
              )
              .toBe(via === "tenant view" ? false : !quotes); // the view's no-text control reads false (LEAD STEER (1), fi-security 21:25:17Z ruling (a))
          });
        }
});
