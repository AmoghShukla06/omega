/**
 * (security-0219): the public `memoryRecordVisibleToScopeIdentity` takes `(record, identity)` and grants no
 * cross-tenant visibility, whatever a caller passes after them. The administrator's absent-org reach across organizations
 * is the tenant gate's alone, through an internal three-argument variant that no package entry point exports.
 *
 * fi-security ruling 12-01: "add an internal (not exported from the package entry points) 3-argument variant that
 * keeps administratorAcrossTenants, used by the tenant gate where the flag is needed; the public export takes (record,
 * identity) only".
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import { InMemoryMemoryStore, memoryRecordVisibleToScopeIdentity, type MemoryRecord, type MemoryScopeIdentity, type MemoryTenancy } from "./index.js";

const at = "2026-01-01T00:00:00.000Z";
/** A `user` record of owner u1 in organization org-a: foreign to a caller that names u1 and no organization. */
const foreign: MemoryRecord = {
  id: "mem_ome174_a", scope: "user", ownerId: "u1", orgId: "org-a", kind: "semantic", content: "org A user fact",
  tags: [], importance: 0.5, createdAt: at, updatedAt: at
} as MemoryRecord;
const ownerOnly: MemoryScopeIdentity = { ownerId: "u1" };
const ENTRY_POINTS = ["./index.js", "./stores/memory.js", "./machinery.js", "./backends/index.js", "./memory-store-conformance.js"] as const;
const INTERNAL_NAME = "memoryRecordVisibleToScopeIdentityAcrossTenants";

describe("the public visibility predicate takes (record, identity) only", () => {
  it("RED: a cast call passing true as a third argument still withholds a foreign-tenant record", () => {
    const call = memoryRecordVisibleToScopeIdentity as unknown as (record: MemoryRecord, identity: MemoryScopeIdentity, flag: boolean) => boolean;
    expect(call(foreign, ownerOnly, true)).toBe(false);
    expect(call(foreign, {}, true)).toBe(false);
  });

  it("RED: the emitted function declares exactly the two parameters (record, identity)", () => {
    const source = Function.prototype.toString.call(memoryRecordVisibleToScopeIdentity);
    const declared = /^function\s+memoryRecordVisibleToScopeIdentity\s*\(([^)]*)\)/.exec(source)?.[1];
    expect(declared?.split(",").map((parameter) => parameter.trim())).toEqual(["record", "identity"]);
  });

  it("RED (type level, checked by tsc): the public signature has no third parameter", () => {
    expectTypeOf(memoryRecordVisibleToScopeIdentity).parameters.toEqualTypeOf<[MemoryRecord, MemoryScopeIdentity]>();
    // @ts-expect-error the public predicate takes no administrator flag.
    expect(memoryRecordVisibleToScopeIdentity(foreign, ownerOnly, true)).toBe(false);
  });

  it("CONTROL: the record's own organization sees it; another organization does not", () => {
    expect(memoryRecordVisibleToScopeIdentity(foreign, { ownerId: "u1", orgId: "org-a" })).toBe(true);
    expect(memoryRecordVisibleToScopeIdentity(foreign, { ownerId: "u1", orgId: "org-b" })).toBe(false);
    expect(memoryRecordVisibleToScopeIdentity(foreign, ownerOnly)).toBe(false);
  });
});

describe("the tenant gate's internal three-argument variant", () => {
  it("RED: the internal variant keeps the administrator's absent-org reach and is off by default", async () => {
    const internal = await import("./internal/scope-visibility-across-tenants.js");
    expect(internal.memoryRecordVisibleToScopeIdentityAcrossTenants(foreign, ownerOnly, true)).toBe(true);
    expect(internal.memoryRecordVisibleToScopeIdentityAcrossTenants(foreign, ownerOnly, false)).toBe(false);
    // A named organization still narrows the administrator's filter.
    expect(internal.memoryRecordVisibleToScopeIdentityAcrossTenants(foreign, { ownerId: "u1", orgId: "org-b" }, true)).toBe(false);
    // Secondary identity checks still apply.
    expect(internal.memoryRecordVisibleToScopeIdentityAcrossTenants(foreign, { ownerId: "u2" }, true)).toBe(false);
  });

  it("RED: the internal variant accepts only a boolean administrator flag (a truthy non-boolean grants nothing)", async () => {
    const internal = await import("./internal/scope-visibility-across-tenants.js");
    const loose = internal.memoryRecordVisibleToScopeIdentityAcrossTenants as unknown as (record: MemoryRecord, identity: MemoryScopeIdentity, flag: unknown) => boolean;
    expect(loose(foreign, ownerOnly, "true")).toBe(false);
    expect(loose(foreign, ownerOnly, 1)).toBe(false);
  });

  it("CONTROL: no package entry point exports the internal variant", async () => {
    for (const entry of ENTRY_POINTS) {
      const module = (await import(entry)) as Record<string, unknown>;
      expect(Object.keys(module), entry).not.toContain(INTERNAL_NAME);
    }
  });
});

const TENANCIES = ["single-org", "multi-tenant"] as const;

async function administratorSeeded(tenancy: MemoryTenancy) {
  const store = new InMemoryMemoryStore({ tenancy, embedder: null, lexical: null });
  const base = { scope: "user" as const, tags: [], importance: 0.5 };
  const inA = await store.put({ ...base, ownerId: "u1", orgId: "org-a", content: "org A user fact" });
  const inB = await store.put({ ...base, ownerId: "u1", orgId: "org-b", content: "org B user fact" });
  await store.put({ ...base, ownerId: "u2", orgId: "org-b", content: "other owner's fact" });
  return { store, inA, inB };
}
const contents = (records: MemoryRecord[]): string[] => records.map((record) => record.content).sort();

describe("the tenant gate's administrator path, through the internal variant", () => {
  it.each(TENANCIES)("CONTROL: an allTenants list with an owner-only filter sees the owner's records in every organization (%s)", async (tenancy) => {
    const { store } = await administratorSeeded(tenancy);
    expect(contents(await store.list(undefined, { identity: ownerOnly, allTenants: true }))).toEqual(["org A user fact", "org B user fact"]);
  });

  it.each(TENANCIES)("CONTROL: an allTenants audited delete with an owner-only filter reaches the owner's record in another organization (%s)", async (tenancy) => {
    const { store, inA, inB } = await administratorSeeded(tenancy);
    const actor = { userId: "platform-admin" };
    expect(await store.delete(inA.id, { identity: ownerOnly, allTenants: true, actor })).toBe(true);
    expect(await store.delete(inB.id, { identity: ownerOnly, allTenants: true, actor })).toBe(true);
  });

  it("CONTROL: an ordinary caller's list with the same owner-only identity sees no organization's record (single-org)", async () => {
    const { store } = await administratorSeeded("single-org");
    expect(await store.list(undefined, { identity: ownerOnly })).toEqual([]);
  });
});
