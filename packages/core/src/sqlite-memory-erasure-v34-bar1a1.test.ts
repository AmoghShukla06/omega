import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  verifiablyDeleteMemory,
  type MemoryOperation,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.4 RED for P1 BAR1A-1 (review #17722) on SqliteMemoryStore: a nested object inside an op entry (actor.metadata.note) that
// carries its own id/scope/agentId self-places outside the erased record's scope and hides a quote {memoryId, text} of the erased
// record, so the erase receipt reads verified:true while another entry still holds the erased id and text.
// Evidence class: deterministic fixtures through public entry points (no model, no network, no secrets; synthetic canary only).
//
// Matrix: tenancy (single-org {}, multi-tenant org-a) x residual carrier (a plain-deleted same-scope peer's put entry; a link.create
// entry between two live peers) x note shape (wrapped / unwrapped control / wrappedNoScope) x erase path (raw store single-org or the
// administrator Proxy multi-tenant; the org-a / owner-a tenant view).
// Assertion per cell: NEVER (receipt.verified === true AND the op log of the other entries still holds the erased id or the canary).

const CANARY = "ZZV34_BAR1A1_SYNTH_CANARY";
const SECRET = `Ana ${CANARY} note`;
const owner = "owner-a";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const T = { timeout: 60_000 };
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Tenancy = "single-org" | "multi-tenant";
type Carrier = "deleted-peer-put" | "link-create";
type Shape = "wrapped" | "unwrapped" | "wrappedNoScope";
type Path = "raw-or-admin" | "view";

const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed already */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(
  tenancy: Tenancy,
): Promise<{ store: SqliteMemoryStore; log: () => Promise<MemoryOperation[]> }> {
  const options = tenancy === "multi-tenant" ? { tenancy: "multi-tenant" as const } : {};
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v34-bar1a1-sqlite-"));
  dirs.push(dir);
  const file = join(dir, "mem.db");
  const store = await SqliteMemoryStore.open(file, options);
  stores.push(store);
  const log = async (): Promise<MemoryOperation[]> => {
    const next = await SqliteMemoryStore.open(file, options);
    try {
      return await next.listOperations();
    } finally {
      next.close();
    }
  };
  return { store, log };
}

/** A raw store used by an administrator: it lists and deletes across tenants (the 17350 admin Proxy). */
function administrator(store: SqliteMemoryStore | MemoryStore): MemoryStore {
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

const rec = (tenancy: Tenancy, content: string): RecordInput =>
  ({
    ...(tenancy === "multi-tenant" ? { orgId: "org-a" } : {}),
    ownerId: owner,
    scope: "user" as const,
    content,
    tags: [],
    importance: 0.5,
  }) as RecordInput;

function noteOf(shape: Shape, anaId: string): Record<string, unknown> {
  const quote = { memoryId: anaId, field: "content", text: SECRET };
  if (shape === "wrapped")
    return { note: { id: "n-1", scope: "agent", agentId: "agent-z", quote } };
  if (shape === "wrappedNoScope") return { note: { id: "n-1", agentId: "agent-z", quote } };
  return { note: { quote } };
}

interface Cell {
  readonly tenancy: Tenancy;
  readonly carrier: Carrier;
  readonly shape: Shape;
  readonly path: Path;
}
const cells: Cell[] = [];
for (const tenancy of ["single-org", "multi-tenant"] as const)
  for (const carrier of ["deleted-peer-put", "link-create"] as const)
    for (const shape of ["wrapped", "unwrapped", "wrappedNoScope"] as const)
      for (const p of ["raw-or-admin", "view"] as const)
        cells.push({ tenancy, carrier, shape, path: p });

describe("v3.4 BAR1A-1 (SQLite): a nested self-placed object in an op entry never hides the erased id or text under verified:true", () => {
  for (const cell of cells) {
    it(`sqlite / ${cell.tenancy} / ${cell.carrier} / ${cell.shape} / ${cell.path}`, T, async () => {
      const { store, log } = await open(cell.tenancy);
      const ana = await store.put(rec(cell.tenancy, SECRET));
      const actor = { userId: "u-1", metadata: noteOf(cell.shape, ana.id) } as {
        userId: string;
        metadata: never;
      };
      if (cell.carrier === "deleted-peer-put") {
        const bo = await store.put(rec(cell.tenancy, "Bo"), { actor });
        expect(
          await store.delete(bo.id, cell.tenancy === "multi-tenant" ? admin : undefined),
          "fixture: plain delete of the peer",
        ).toBe(true);
      } else {
        const bo = await store.put(rec(cell.tenancy, "Bo")),
          cy = await store.put(rec(cell.tenancy, "Cy"));
        await store.createLink({ sourceId: bo.id, targetId: cy.id, kind: "supports" }, actor);
      }
      const before = JSON.stringify((await log()).filter((op) => op.memoryId !== ana.id));
      expect(
        before.includes(ana.id) && before.includes(CANARY),
        "fixture: another entry names the erased id and quotes its text",
      ).toBe(true);

      const on: MemoryStore =
        cell.path === "view"
          ? createTenantScopedMemoryStore(
              store as unknown as MemoryStore,
              { ...(cell.tenancy === "multi-tenant" ? { orgId: "org-a" } : {}), ownerId: owner },
              cell.tenancy === "multi-tenant" ? { tenancy: "multi-tenant" } : undefined,
            )
          : cell.tenancy === "multi-tenant"
            ? administrator(store)
            : (store as unknown as MemoryStore);
      const receipt = await verifiablyDeleteMemory(on, ana.id, FAST);

      const after = JSON.stringify((await log()).filter((op) => op.memoryId !== ana.id));
      const residual = after.includes(ana.id) || after.includes(CANARY);
      expect(
        receipt.verified === true && residual,
        "verified:true while another entry still holds the erased id or text",
      ).toBe(false);
    });
  }
});
