import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { exportPortableMemoryBundleFromStore } from "./memory-portability.js";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConnector, type MemoryStore } from "./stores/memory.js";

// r7 P1-10 (fi-security): erasing a conversation turn must reach the conversation facts derived from it. A fact names its
// supporting turns in metadata.fact.sourceRecordIds, and its metadata.fact.object is writer-supplied text that the write gate does not
// screen, so it can hold the erased turn's data. Before the fix the erase left such a fact readable (search, get, portable export) and
// the receipt read verified:true. Rule under test: a fact of the erased record's tenant and scope any of whose sourceRecordIds is the
// erased id is erased with it (a multi-source fact too, since it may carry the erased turn's data); a fact of another tenant or scope
// that names the id is neither erased nor counted against the receipt.

const OBJECT_CANARY = "P110_CANARY_fact_object_ana_private_contact_7731";
const MULTI_CANARY = "P110_CANARY_multi_source_fact_object_ana_2290";
const OTHER_CANARY = "P110_CANARY_unrelated_fact_object_kept_4410";
const tenants = { a: { orgId: "org-a", ownerId: "owner-a" }, b: { orgId: "org-b", ownerId: "owner-b" } };
type Binding = { readonly orgId: string; readonly ownerId: string; readonly agentId: string; readonly sessionId: string };
const sessionA: Binding = { ...tenants.a, agentId: "agent-a", sessionId: "session-a" };
const otherSessionA: Binding = { ...tenants.a, agentId: "agent-a", sessionId: "session-other" };
const sessionB: Binding = { ...tenants.b, agentId: "agent-b", sessionId: "session-b" };
const options = { tenancy: "multi-tenant" as const };

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

async function open(backend: "memory" | "file"): Promise<MemoryConnector & MemoryStore> {
  if (backend === "memory") return new InMemoryMemoryStore(options) as unknown as MemoryConnector & MemoryStore;
  const dir = await mkdtemp(path.join(tmpdir(), "omega-p1-10-")); dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"), options) as unknown as MemoryConnector & MemoryStore; // default encryption
}

function administrator(store: MemoryConnector): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, { get(inner, key) {
    if (key === "list") return (scope: Parameters<MemoryStore["list"]>[0]) => inner.list(scope, { allTenants: true });
    if (key === "delete") return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) => inner.delete(id, { ...opts, allTenants: true, actor: { userId: "fixture-administrator" } });
    const held = Reflect.get(inner, key); return typeof held === "function" ? held.bind(inner) : held;
  } });
}

const source = (turnId: string, turnIndex: number, sessionId: string) => ({ version: "omega-conversation-raw/v1", conversationId: "conv-1", sessionId,
  turnIndex, turnId, speaker: "ana", role: "user", coordinateSystem: "stored-record", originalSpan: { start: 0, end: 30 }, participants: [{ id: "ana", name: "Ana" }] });

function turn(binding: Binding, turnId: string, turnIndex: number, content: string) {
  return { ...binding, scope: "session" as const, kind: "episodic" as const, content, tags: ["conversation"], importance: 0.3,
    metadata: { source: source(turnId, turnIndex, binding.sessionId) } };
}

/** A conversation fact shaped like extract/conversation-facts.ts and ingest/pipeline.ts write it. */
function fact(binding: Binding, sourceRecordIds: readonly string[], object: string, relation: string) {
  const canonicalKey = JSON.stringify(["omega-conversation-fact/v1", "ana", relation, object]);
  return { ...binding, scope: "session" as const, kind: "semantic" as const, content: `Ana ${relation} a contact detail`, tags: ["conversation", "conversation-fact"], importance: 0.5,
    metadata: { source: source("t1", 0, binding.sessionId), fact: { version: "omega-conversation-fact/v1", canonicalKey, subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
      subject: "Ana", relation, object, assertionStatus: "asserted", negated: false, event: false,
      sourceRecordIds: [...sourceRecordIds], sourceTurnIds: sourceRecordIds.map((_, at) => `t${at + 1}`),
      sourceSpans: sourceRecordIds.map((recordId, at) => ({ recordId, turnId: `t${at + 1}`, start: 0, end: 10, quote: "Ana shared" })), participants: [{ id: "ana", name: "Ana" }] } } };
}

async function readable(store: MemoryConnector & MemoryStore, view: MemoryStore, id: string, text: string): Promise<{ get: boolean; search: boolean; export: boolean }> {
  const got = await (store as unknown as InMemoryMemoryStore).get(id, { identity: sessionA });
  const hits = await view.search({ text: "Ana contact detail", scopes: ["session", "agent", "user", "org", "workspace", "global"], limit: 50 } as never);
  const bundle = await exportPortableMemoryBundleFromStore(view, { exporterId: "p1-10-test" });
  return { get: JSON.stringify(got ?? null).includes(text), search: JSON.stringify(hits).includes(text), export: JSON.stringify(bundle).includes(text) };
}

// The release receipt has no derived-record fields (those belong to a later lane): a fact the erase could not reach is told by `verified: false` and a value-free `auditVerificationReason`.
const outcome = (receipt: MemoryDeletionReceipt) => ({ verified: receipt.verified, derivedFactReason: receipt.auditVerificationReason === undefined ? undefined : /conversation fact derived from the erased record/.test(receipt.auditVerificationReason) });

for (const backend of ["memory", "file"] as const) {
  for (const boundary of ["administrator", "tenant"] as const) {
    describe(`${backend} store, erase by ${boundary}: a turn's erase reaches the conversation facts derived from it (P1-10)`, () => {
      it("erases a single-source and a multi-source fact of the same tenant and scope, and leaves another tenant's, another scope's and an unrelated fact", async () => {
        const store = await open(backend);
        const viewA = createTenantScopedMemoryStore(store, sessionA, options), viewB = createTenantScopedMemoryStore(store, sessionB, options);
        const viewOther = createTenantScopedMemoryStore(store, otherSessionA, options);
        const t1 = await viewA.put(turn(sessionA, "t1", 0, "Ana shared her contact detail [masked] for the trip"));
        const t2 = await viewA.put(turn(sessionA, "t2", 1, "Bo replied that the trip leaves on Friday morning"));
        const single = await viewA.put(fact(sessionA, [t1.id], OBJECT_CANARY, "shared"));
        const multi = await viewA.put(fact(sessionA, [t2.id, t1.id], MULTI_CANARY, "confirmed"));
        const unrelated = await viewA.put(fact(sessionA, [t2.id], OTHER_CANARY, "planned"));
        const foreign = await viewB.put(fact(sessionB, [t1.id], "P110_foreign_tenant_object_kept_9921", "named"));
        const otherScope = await viewOther.put(fact(otherSessionA, [t1.id], "P110_other_scope_object_kept_5512", "named"));

        expect(await readable(store, viewA, single.id, OBJECT_CANARY), "fixture: the fact holds the canary before the erase").toEqual({ get: true, search: true, export: true });
        const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, t1.id, { verifyAttempts: 1 });

        const ids = new Set((await store.list(undefined, { allTenants: true })).map((record) => record.id));
        expect({ single: ids.has(single.id), multi: ids.has(multi.id) },
          "DEFECT P1-10: the erase of a turn left a fact of the same tenant and scope whose metadata.fact.sourceRecordIds names the erased turn").toEqual({ single: false, multi: false });
        expect(await readable(store, viewA, single.id, OBJECT_CANARY),
          "DEFECT P1-10: the erased turn's data in a derived fact's metadata.fact.object is still readable through get, search or portable export").toEqual({ get: false, search: false, export: false });
        expect({ unrelated: ids.has(unrelated.id), foreign: ids.has(foreign.id), otherScope: ids.has(otherScope.id), t2: ids.has(t2.id) },
          "an erase must not reach an unrelated fact, the other source turn, or another tenant's or another scope's fact that only names the id").toEqual({ unrelated: true, foreign: true, otherScope: true, t2: true });
        expect(outcome(receipt), "the receipt is verified once the derived facts are erased, and another tenant's or scope's id-only reference is not counted")
          .toEqual({ verified: true, derivedFactReason: undefined });
      });

      it("a derived fact the erase could not reach is a residual: verified:false with a value-free reason", async () => {
        const store = await open(backend);
        const viewA = createTenantScopedMemoryStore(store, sessionA, options);
        const t1 = await viewA.put(turn(sessionA, "t1", 0, "Ana shared her contact detail [masked] for the trip"));
        const single = await viewA.put(fact(sessionA, [t1.id], OBJECT_CANARY, "shared"));
        const eraser = boundary === "administrator" ? administrator(store) : viewA;
        const guarded = new Proxy(eraser, { get(inner, key) {
          if (key === "delete") return async (id: string, opts: Parameters<MemoryStore["delete"]>[1]) => id === single.id ? false : inner.delete(id, opts);
          const held = Reflect.get(inner, key); return typeof held === "function" ? held.bind(inner) : held;
        } });
        const receipt = await verifiablyDeleteMemory(guarded, t1.id, { verifyAttempts: 1 });
        expect((await store.list(undefined, { allTenants: true })).some((record) => record.id === single.id), "fixture: the delete of the fact was refused").toBe(true);
        expect(outcome(receipt),
          "DEFECT P1-10: a receipt read verified:true over a surviving fact whose metadata.fact.sourceRecordIds names the erased turn").toEqual({ verified: false, derivedFactReason: true });
        expect(JSON.stringify(receipt), "the receipt names no id of the surviving fact").not.toContain(single.id);
        expect(JSON.stringify(receipt), "the receipt is value-free").not.toContain(OBJECT_CANARY);
      });
    });
  }
}

// The default tenancy, as OmegaRuntime opens its store: one organization, and the same erase rule.
for (const backend of ["memory", "file"] as const) {
  for (const boundary of ["administrator", "tenant"] as const) {
    it(`${backend} store, default tenancy, erase by ${boundary}: a turn's erase reaches its derived fact and leaves another session's (P1-10)`, async () => {
      let store: MemoryConnector & MemoryStore;
      if (backend === "memory") store = new InMemoryMemoryStore() as unknown as MemoryConnector & MemoryStore;
      else { const dir = await mkdtemp(path.join(tmpdir(), "omega-p1-10-")); dirs.push(dir); store = new FileMemoryStore(path.join(dir, "memory.json")) as unknown as MemoryConnector & MemoryStore; }
      const viewA = createTenantScopedMemoryStore(store, sessionA), viewOther = createTenantScopedMemoryStore(store, otherSessionA);
      const t1 = await viewA.put(turn(sessionA, "t1", 0, "Ana shared her contact detail [masked] for the trip"));
      const single = await viewA.put(fact(sessionA, [t1.id], OBJECT_CANARY, "shared"));
      const otherScope = await viewOther.put(fact(otherSessionA, [t1.id], "P110_other_scope_object_kept_5512", "named"));
      const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? store : viewA, t1.id, { verifyAttempts: 1 });
      const ids = new Set((await store.list()).map((record) => record.id));
      expect({ single: ids.has(single.id), otherScope: ids.has(otherScope.id), verified: receipt.verified },
        "DEFECT P1-10: the erase of a turn left its derived fact (metadata.fact.sourceRecordIds names it), or reached another session's fact").toEqual({ single: false, otherScope: true, verified: true });
    });
  }
}
