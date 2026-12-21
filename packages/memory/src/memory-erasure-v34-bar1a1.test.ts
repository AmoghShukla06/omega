import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.4 RED for P1 BAR1A-1 (review #17722): a nested object inside an op entry (actor.metadata.note) that carries its own
// id/scope/agentId self-places outside the erased record's scope and hides a quote {memoryId, text} of the erased record, so the
// erase receipt reads verified:true while another entry still holds the erased id and text.
// Evidence class: deterministic fixtures through public entry points (no model, no network, no secrets; synthetic canary only).
//
// Matrix: store kind (in-memory, file keyed, file plain) x tenancy (single-org {}, multi-tenant org-a) x residual carrier
// (a plain-deleted same-scope peer's put entry; a link.create entry between two live peers) x note shape (wrapped: the note has
// its own id/scope/agentId; unwrapped control: the note has only the quote; wrappedNoScope: id/agentId but no scope) x erase path
// (raw store single-org, or the administrator Proxy multi-tenant; the org-a / owner-a tenant view).
// Assertion per cell: NEVER (receipt.verified === true AND the op log of the other entries still holds the erased id or the canary).
// Both allowed outcomes: the entry is scrubbed and verified:true, or verified:false.

const CANARY = "ZZV34_BAR1A1_SYNTH_CANARY";
const SECRET = `Ana ${CANARY} note`;
const owner = "owner-a";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Kind = "inmemory" | "file-keyed" | "file-plain";
type Tenancy = "single-org" | "multi-tenant";
type Carrier = "deleted-peer-put" | "link-create";
type Shape = "wrapped" | "unwrapped" | "wrappedNoScope";
type Path = "raw-or-admin" | "view";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(
  kind: Kind,
  tenancy: Tenancy,
): Promise<{ store: Store; log: () => Promise<MemoryOperation[]> }> {
  const options = tenancy === "multi-tenant" ? { tenancy: "multi-tenant" as const } : {};
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, log: () => store.listOperations() };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v34-bar1a1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(
      file,
      kind === "file-plain" ? { ...options, encryption: false as const } : options,
    );
  return { store: handle(), log: () => handle().listOperations() }; // the log as stored, read back through a new handle
}

/** A raw store used by an administrator: it lists and deletes across tenants (the 17350 admin Proxy). */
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
  readonly kind: Kind;
  readonly tenancy: Tenancy;
  readonly carrier: Carrier;
  readonly shape: Shape;
  readonly path: Path;
}
const cells: Cell[] = [];
for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
  for (const tenancy of ["single-org", "multi-tenant"] as const)
    for (const carrier of ["deleted-peer-put", "link-create"] as const)
      for (const shape of ["wrapped", "unwrapped", "wrappedNoScope"] as const)
        for (const p of ["raw-or-admin", "view"] as const)
          cells.push({ kind, tenancy, carrier, shape, path: p });

describe("v3.4 BAR1A-1: a nested self-placed object in an op entry never hides the erased id or text under verified:true", () => {
  for (const cell of cells) {
    it(`${cell.kind} / ${cell.tenancy} / ${cell.carrier} / ${cell.shape} / ${cell.path}`, async () => {
      const { store, log } = await open(cell.kind, cell.tenancy);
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
              store,
              { ...(cell.tenancy === "multi-tenant" ? { orgId: "org-a" } : {}), ownerId: owner },
              cell.tenancy === "multi-tenant" ? { tenancy: "multi-tenant" } : undefined,
            )
          : cell.tenancy === "multi-tenant"
            ? administrator(store)
            : store;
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
