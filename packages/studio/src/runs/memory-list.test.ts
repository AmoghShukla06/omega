import { createOmega, createTenantScopedMemoryStore, defineWorkflow, InMemoryMemoryStore, inputStep, outputStep, workflowEdge, type MemoryScopeIdentity, type MemoryStore, type MemoryTenancy } from "@omega/core";
import { studioOpenApiDocument, validateStudioJsonSchema } from "@omega/studio-protocol";
import { describe, expect, it, vi } from "vitest";
import { listRuntimeMemory } from "./memory-list.js";

const identity: MemoryScopeIdentity = { ownerId: "reader", sessionId: "conversation", orgId: "organization" };
const definition = defineWorkflow({ id: "memory-list", name: "Memory", steps: [inputStep("input"), outputStep("output")], edges: [workflowEdge("input", "output")] });
const fixture = (memory: MemoryStore) => ({ workflow: definition.workflow, app: createOmega({ memory }) });
const content = { content: "Remember this", tags: [], importance: 0.5 };

describe("current memory change permissions", () => {
  it("allows the caller's session record and marks shared session and global records read-only", async () => {
    const memory = new InMemoryMemoryStore();
    const own = await memory.put({ ...content, scope: "session", ...identity });
    const shared = await memory.put({ ...content, scope: "session", sessionId: "conversation" });
    const global = await memory.put({ ...content, scope: "global" });
    const result = await listRuntimeMemory(fixture(memory), identity);
    expect(result).toMatchObject({ available: true, records: expect.arrayContaining([
      expect.objectContaining({ id: own.id, changeable: true, shared: false }),
      expect.objectContaining({ id: global.id, changeable: false, shared: true })
    ]) });
    expect(JSON.stringify(result)).not.toMatch(/ownerId|orgId|sessionId/);
    const anonymous = await listRuntimeMemory(fixture(memory), { sessionId: "conversation" });
    expect(anonymous).toMatchObject({ available: true, records: expect.arrayContaining([
      expect.objectContaining({ id: shared.id, changeable: false, shared: true })
    ]) });
  });

  it("excludes another user's record even when the underlying list is unfiltered", async () => {
    const memory = new InMemoryMemoryStore();
    const foreign = await memory.put({ ...content, scope: "session", ...identity, ownerId: "someone-else" });
    vi.spyOn(memory, "list").mockResolvedValue([foreign]);
    expect(await listRuntimeMemory(fixture(memory), identity)).toEqual({ available: true, records: [] });
  });

  // (packages/memory/src/stores/memory-org-less-records.ts:71-77): in a multi-tenant store, a caller naming an
  // orgId lists an org-less record only when it is a `user` record of the caller's own ownerId; "an org-less record is no
  // organization's". The org-less fixture is the caller's own `user` record, so it stays listed and the cell still reads
  // the class getter's tenancy through `changeable`; the org-less `session` record is withheld.
  it("matches the tenant view when a custom store declares tenancy with a class getter", async () => {
    const backing = new InMemoryMemoryStore();
    const legacy = await backing.put({ ...content, scope: "user", ownerId: "reader" });
    const legacySession = await backing.put({ ...content, scope: "session", ownerId: "reader", sessionId: "conversation" });
    class CustomStore implements MemoryStore {
      get tenancy() { return "multi-tenant" as const; }
      put = backing.put.bind(backing);
      search = backing.search.bind(backing);
      list = async () => [legacy, legacySession];
      delete = backing.delete.bind(backing);
    }
    const memory = new CustomStore();
    expect(await listRuntimeMemory(fixture(memory), identity)).toMatchObject({ available: true, records: [
      expect.objectContaining({ id: legacy.id, changeable: false })
    ] });
    expect(await createTenantScopedMemoryStore(memory, identity).delete(legacy.id)).toBe(false);
  });

  // (memory-org-less-records.ts:71-77): the restored org-less `user` record of the caller stays listed under both
  // tenancies and is changeable only in single-org; the restored org-less `session` record is withheld under multi-tenant.
  it.each<MemoryTenancy>(["single-org", "multi-tenant"])("matches delete permissions for restored records under %s tenancy", async (tenancy) => {
    const memory = new InMemoryMemoryStore({ tenancy });
    const bound = await memory.put({ ...content, scope: "session", ...identity });
    const { orgId: _org, ...withoutOrg } = bound;
    const legacy = { ...withoutOrg, scope: "user" as const, id: "legacy" };
    const legacySession = { ...withoutOrg, id: "legacy-session" };
    vi.spyOn(memory, "list").mockResolvedValue([bound, legacy, legacySession]);
    const result = await listRuntimeMemory(fixture(memory), identity);
    expect(result).toMatchObject({ available: true, records: expect.arrayContaining([
      expect.objectContaining({ id: bound.id, changeable: true, shared: false }),
      expect.objectContaining({ id: legacy.id, changeable: tenancy === "single-org", shared: false })
    ]) });
    const ids = result.available ? result.records.map((record) => record.id) : [];
    expect(ids).toHaveLength(tenancy === "single-org" ? 3 : 2);
    if (tenancy === "single-org") {
      expect(result).toMatchObject({ records: expect.arrayContaining([
        expect.objectContaining({ id: legacySession.id, changeable: true, shared: false })
      ]) });
    } else {
      expect(ids).not.toContain(legacySession.id);
    }
  });
});

// The record's own kind (MemoryRecord.kind) reaches the run memory list as memoryKind, checked against the document.
describe("current memory reports the record's memory kind", () => {
  const document = studioOpenApiDocument();
  const listed = async (memory: MemoryStore) => {
    const result = await listRuntimeMemory(fixture(memory), identity);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunMemory" }, result, document)).toEqual([]);
    if (!result.available) throw new Error("memory unavailable");
    return Object.fromEntries(result.records.map((record) => [record.content, record as unknown as Record<string, unknown>]));
  };

  it("semantic, procedural and preference records report memoryKind; a record without one omits it", async () => {
    const memory = new InMemoryMemoryStore();
    for (const kind of ["semantic", "procedural", "preference", "episodic", "working"] as const) {
      await memory.put({ ...content, scope: "session", ...identity, kind, content: `Synthetic ${kind} record.` });
    }
    await memory.put({ ...content, scope: "session", ...identity, content: "Synthetic record without a kind." });
    const records = await listed(memory);
    expect(Object.fromEntries(Object.entries(records).map(([text, record]) => [text, record.memoryKind]))).toEqual({
      "Synthetic semantic record.": "semantic", "Synthetic procedural record.": "procedural", "Synthetic preference record.": "preference",
      "Synthetic episodic record.": "episodic", "Synthetic working record.": "working", "Synthetic record without a kind.": undefined
    });
    expect(Object.hasOwn(records["Synthetic record without a kind."]!, "memoryKind")).toBe(false);
  });

  it("a kind outside MemoryKind, or one the record only inherits, is omitted", async () => {
    const memory = new InMemoryMemoryStore();
    const known = await memory.put({ ...content, scope: "session", ...identity, kind: "preference", content: "Synthetic known kind." });
    const unknown = { ...(await memory.put({ ...content, scope: "session", ...identity, content: "Synthetic unknown kind." })), kind: "tool_call" };
    const { kind: _kind, ...plain } = await memory.put({ ...content, scope: "session", ...identity, kind: "semantic", content: "Synthetic inherited kind." });
    const inherited = Object.assign(Object.create({ kind: "semantic" }) as object, plain);
    vi.spyOn(memory, "list").mockResolvedValue([known, unknown, inherited] as Awaited<ReturnType<InMemoryMemoryStore["list"]>>);
    const records = await listed(memory);
    expect(records["Synthetic known kind."]).toMatchObject({ memoryKind: "preference" });
    for (const text of ["Synthetic unknown kind.", "Synthetic inherited kind."]) {
      expect(records[text], text).toBeDefined();
      expect(Object.hasOwn(records[text]!, "memoryKind"), text).toBe(false);
    }
  });
});
