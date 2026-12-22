import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  erasureEntryWriteGuard,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryRecord,
  type MemoryStore,
} from "./stores/memory.js";

// v3.7 items 6 (R1) and 7 (fi-security rulings on v3.6, lead steer). Evidence class: deterministic fixtures. The guard cells call the shared
// write guard (erasureEntryWriteGuard, exported) over crafted logs in the core shape; the store cells run verifiablyDeleteMemory over an in-memory
// store whose log holds an administrator's tenant-id repair (rewriteHeldTenantIds) or a crafted entry. No model, no network. Synthetic canaries only.
//
// R1: the tenant-id-repair boundary entry is writable ONLY when (a) same record id, (b) the repaired organization equals the erased record's,
// (c) the owner matches, (d) it is a tenant-id repair put, all proven from the store. A repair to ANOTHER organization and a repair whose
// organization cannot be proven stay unwritten and counted (the receipt is not verified:true while the entry holds the text).
// Item 7: owner "" is no owner, never a wildcard; owners compare exactly; `before` is read before `after`; an entry the guard cannot attribute
// is not written. Each cell says whether it is cross-org (an entry of another organization, or of an unproven one).

const at = "2026-11-27T00:00:00.000Z";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
function administrator(store: InMemoryMemoryStore): MemoryStore {
  return new Proxy(store as MemoryStore, {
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

const TEXT = "ZZV37_R1W7_SYNTH_CANARY private note";
const PLACE = {
  scope: "session" as const,
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const { orgId: _o, ...LOGGED } = PLACE;
void _o; // a logged snapshot carries no organization
const rec = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  ...LOGGED,
  content: TEXT,
  tags: [],
  importance: 0.5,
  createdAt: at,
  updatedAt: at,
  ...extra,
});
const live = (id: string, extra: Record<string, unknown> = {}): MemoryRecord =>
  ({ ...rec(id), orgId: "org-a", ...extra }) as MemoryRecord;
const guardOf = (
  store: object,
  erasedId: string,
  log: readonly object[],
  held: readonly MemoryRecord[],
) => {
  const byId = new Map(held.map((record) => [record.id, record]));
  return erasureEntryWriteGuard(
    store,
    erasedId,
    log,
    (key) => byId.get(key),
    () => held,
  );
};
const repair = (
  id: string,
  after: Record<string, unknown>,
  fields: readonly object[] = [{ field: "ownerId", held: '["owner-a"]', to: "owner-a" }],
) => ({
  id: "op-repair",
  kind: "record.put",
  createdAt: at,
  memoryId: id,
  before: rec(id, { ownerId: ["owner-a"] }),
  after: { ...rec(id), ...after },
  metadata: { tenantIdRepair: { fields } },
});

describe("R1 guard: the tenant-id-repair boundary entry of the erased record itself", () => {
  it("r1 RED same record, same organization (org-a, from the live record), same owner: the repair entry is written (cross-org: no)", () => {
    const entry = repair("mem_x", {});
    expect(guardOf({}, "mem_x", [entry], [live("mem_x")])(entry)).toBe(true);
  });
  it("r1 RED single-org store, no organization on either side (mem0.red2 shape): written (cross-org: no)", () => {
    const entry = repair("mem_x", {});
    expect(
      guardOf(
        { tenancy: "single-org" },
        "mem_x",
        [entry],
        [live("mem_x", { orgId: undefined })],
      )(entry),
    ).toBe(true);
  });
  it("r1 RED a repair to ANOTHER organization (the repair names orgId -> org-b; the erased record is org-a): not written (cross-org: yes)", () => {
    const entry = repair("mem_x", {}, [{ field: "orgId", held: "org-a", to: "org-b" }]);
    expect(guardOf({}, "mem_x", [entry], [live("mem_x")])(entry)).toBe(false);
  });
  it("r1 RED a repair whose after snapshot names another organization: not written (cross-org: yes)", () => {
    const entry = repair("mem_x", { orgId: "org-b" });
    expect(guardOf({}, "mem_x", [entry], [live("mem_x")])(entry)).toBe(false);
  });
  it("r1 RED a repair whose organization cannot be proven (multi-tenant store, no organization on either side): not written (cross-org: unproven)", () => {
    const entry = repair("mem_x", {});
    expect(guardOf({}, "mem_x", [entry], [live("mem_x", { orgId: undefined })])(entry)).toBe(false);
  });
  it("r1 RED a repair whose erased record cannot be placed (no live record, no held place): not written (cross-org: unproven)", () => {
    const entry = repair("mem_x", {});
    expect(guardOf({}, "mem_x", [entry], [])(entry)).toBe(false);
  });
  it("r1 RED a repair whose owner differs from the erased record's: not written (cross-org: no)", () => {
    const entry = repair("mem_x", { ownerId: "owner-zz-b" });
    expect(guardOf({}, "mem_x", [entry], [live("mem_x")])(entry)).toBe(false);
  });
  it("r1 RED a plain put (no tenantIdRepair) before a delete of the id stays a boundary: not written", () => {
    const log = [
      { id: "op1", kind: "record.put", createdAt: at, memoryId: "mem_x", after: rec("mem_x") },
      { id: "op2", kind: "record.delete", createdAt: at, memoryId: "mem_x", before: rec("mem_x") },
      { id: "op3", kind: "record.put", createdAt: at, memoryId: "mem_x", after: rec("mem_x") },
    ];
    const guard = guardOf({}, "mem_x", log, [live("mem_x")]);
    expect(log.map((entry) => guard(entry))).toEqual([false, false, true]);
  });
});

describe("R1 store: an erase leaves an unprovable or other-organization repair entry byte-identical and the receipt counts it", () => {
  const seed = (store: InMemoryMemoryStore, extra: Record<string, unknown>) => {
    const held = {
      id: "mem-held",
      scope: "user",
      ownerId: ["owner-a"],
      content: TEXT,
      tags: [],
      importance: 0.5,
      createdAt: at,
      updatedAt: at,
      ...extra,
    };
    (Reflect.get(store, "records") as Map<string, unknown>).set(held.id, held);
  };
  it("r1 RED multi-tenant store, a legacy org-less record repaired by an administrator: the repair entry is not written; verified:false (cross-org: unproven)", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    seed(store, {});
    await store.rewriteHeldTenantIds(
      "mem-held",
      { ownerId: "owner-a" },
      { actor: { userId: "admin" }, allTenants: true },
    );
    const before = JSON.stringify(await store.listOperations({ allTenants: true }));
    const receipt = await verifiablyDeleteMemory(administrator(store), "mem-held", {
      verifyAttempts: 1,
      verifyRetryDelayMs: 0,
    });
    const ops = await store.listOperations({ allTenants: true });
    expect(
      JSON.stringify(ops.find((op) => op.id === JSON.parse(before)[0].id)),
      "the repair entry is byte-identical",
    ).toBe(JSON.stringify(JSON.parse(before)[0]));
    expect(receipt.verified, "counted: not verified while the entry holds the text").toBe(false);
  });
  it("r1 RED multi-tenant store, an org-a record repaired by an administrator: the repair entry IS scrubbed and the receipt verifies (cross-org: no)", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    seed(store, { orgId: "org-a" });
    await store.rewriteHeldTenantIds(
      "mem-held",
      { ownerId: "owner-a" },
      { actor: { userId: "admin" }, allTenants: true },
    );
    const receipt = await verifiablyDeleteMemory(administrator(store), "mem-held", {
      verifyAttempts: 1,
      verifyRetryDelayMs: 0,
    });
    expect(
      JSON.stringify(await store.listOperations({ allTenants: true })),
      "the repair entry was scrubbed",
    ).not.toContain(TEXT);
    expect(receipt.verified).toBe(true);
  });
  it("r1 RED a crafted repair entry naming another organization stays byte-identical and the receipt reads verified:false (cross-org: yes)", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    seed(store, { orgId: "org-a" });
    await store.rewriteHeldTenantIds(
      "mem-held",
      { ownerId: "owner-a" },
      { actor: { userId: "admin" }, allTenants: true },
    );
    const log = Reflect.get(store, "operations") as MemoryOperation[];
    log[0] = {
      ...log[0]!,
      metadata: { tenantIdRepair: { fields: [{ field: "orgId", held: "org-b", to: "org-b" }] } },
    } as MemoryOperation;
    const kept = JSON.stringify(log[0]);
    const receipt = await verifiablyDeleteMemory(administrator(store), "mem-held", {
      verifyAttempts: 1,
      verifyRetryDelayMs: 0,
    });
    expect(
      JSON.stringify(
        (await store.listOperations({ allTenants: true })).find(
          (op) => op.id === JSON.parse(kept).id,
        ),
      ),
    ).toBe(kept);
    expect(receipt.verified).toBe(false);
  });
});

describe("item 7 guard: another record's entry (b2wn1-snapshot-owner, b2wn1-empty-owner) and the erased record's own entry", () => {
  const E = live("mem_e"),
    X = live("mem_x");
  const cells: ReadonlyArray<
    [
      name: string,
      memoryId: string,
      before: object | undefined,
      after: object | undefined,
      crossOrg: string,
    ]
  > = [
    [
      "another record, before = another owner, after = same owner",
      "mem_x",
      rec("mem_x", { ownerId: "owner-zz-b" }),
      rec("mem_x"),
      "no",
    ],
    [
      "another record, before = another organization, after = same",
      "mem_x",
      rec("mem_x", { orgId: "org-zz-b" }),
      rec("mem_x"),
      "yes",
    ],
    [
      "another record, after = empty owner (no owner)",
      "mem_x",
      undefined,
      rec("mem_x", { ownerId: "" }),
      "no",
    ],
    [
      "another record, after = owner absent (no owner)",
      "mem_x",
      undefined,
      rec("mem_x", { ownerId: undefined }),
      "no",
    ],
    [
      "own entry, before = another owner, after = same owner",
      "mem_e",
      rec("mem_e", { ownerId: "owner-zz-b" }),
      rec("mem_e"),
      "no",
    ],
    [
      "own entry, before = another organization, after = same",
      "mem_e",
      rec("mem_e", { orgId: "org-zz-b" }),
      rec("mem_e"),
      "yes",
    ],
    [
      "own entry, after = empty owner (no owner)",
      "mem_e",
      undefined,
      rec("mem_e", { ownerId: "" }),
      "no",
    ],
  ];
  for (const [name, memoryId, before, after, crossOrg] of cells) {
    it(`w7 RED ${name}: not written (cross-org: ${crossOrg})`, () => {
      const entry = {
        id: "op1",
        kind: "record.update",
        createdAt: at,
        memoryId,
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
      };
      expect(guardOf({}, "mem_e", [entry], [E, X])(entry)).toBe(false);
    });
  }
  it("w7 control: another record's entry with the same owner and place on both sides is written", () => {
    const entry = {
      id: "op1",
      kind: "record.update",
      createdAt: at,
      memoryId: "mem_x",
      before: rec("mem_x"),
      after: rec("mem_x", { tags: ["x"] }),
    };
    expect(guardOf({}, "mem_e", [entry], [E, X])(entry)).toBe(true);
  });
  it("w7 control: the erased record's own entry with the same owner and place on both sides is written", () => {
    const entry = {
      id: "op1",
      kind: "record.update",
      createdAt: at,
      memoryId: "mem_e",
      before: rec("mem_e"),
      after: rec("mem_e", { tags: ["x"] }),
    };
    expect(guardOf({}, "mem_e", [entry], [E, X])(entry)).toBe(true);
  });
});
