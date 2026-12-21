import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type VerifiableDeleteReceipt } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  InMemoryMemoryStore,
  type MemoryConnector,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3 F2 (RED): an op-log entry or a record whose tenant is UNKNOWN is not a match for an administrator's erase. A logged
// `record.*` snapshot carries no orgId, so once its record is gone (plain-deleted) the snapshot says nothing about whose it is; a live
// record of another organization that reuses the erased record's agentId / sessionId, or a record with no orgId at all on either side,
// is likewise not the erased record's own. In all those cases the erase must leave the other record's entries (and the live record)
// byte-identical and must not count the id-only reference against the receipt. Evidence class: deterministic fixtures through public
// entry points only (no model, no network).
//
// InMemoryMemoryStore has no file, so there is no "fresh handle on the same file". For the crash / fresh-handle case (2) the most faithful
// public route is: delete with redactContent (the delete entry is written, no redaction yet), then open a NEW InMemoryMemoryStore with the
// same options and carry the old store's live records, links, blocks and operation log into it with importPortableState (the public
// MemoryPortableStateImporter), and run the erase on that new handle. What InMemory cannot lose across a restart: nothing, it has no
// persistence, so this models the restart by hand. What the new handle does lose, exactly as a restarted file store does, is what the
// old process held only in memory: the erased record's tenant and scope noted at its delete (noteErasedRecordPlace), so the erase can
// place the erased record only from its own logged snapshots, which carry no orgId.
//
// Reused ids: the other organization (org-b) reuses the erased record's ownerId, agentId and sessionId, so that the only id that tells
// the two apart is the orgId, which a logged snapshot does not carry.

const CONTENT = "Ana F2_ERASURE_CANARY_1 private note";
const TAG = "F2_ERASURE_CANARY_2";
const tenants = {
  a: { orgId: "org-a", ownerId: "owner-a" },
  b: { orgId: "org-b", ownerId: "owner-b" },
};
const shared = {
  a: { orgId: "org-a", ownerId: "owner-shared" },
  b: { orgId: "org-b", ownerId: "owner-shared" },
}; // org-b reuses org-a's ownerId
const sessionIds = { agentId: "agent-a", sessionId: "session-a" };

const shapes = {
  sourceId: (id: string) => ({ edge: { sourceId: id, kind: "supports" } }),
  targetId: (id: string) => ({ edge: { targetId: id, kind: "supports" } }),
  memoryIdField: (id: string) => ({ cite: { memoryId: id, field: "summary" } }),
} as const;
type Shape = keyof typeof shapes;
type Entry = "verifiablyDeleteMemory" | "delete+redactMemoryOperations";
const entries: readonly Entry[] = ["verifiablyDeleteMemory", "delete+redactMemoryOperations"];
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };

function open(multiTenant = true) {
  const options = multiTenant ? { tenancy: "multi-tenant" as const } : {};
  const store = new InMemoryMemoryStore(options);
  return {
    store,
    options,
    storedLog: async (): Promise<MemoryOperation[]> => store.listOperations(),
  };
}

/** A raw store used by an administrator: it lists and deletes across tenants. */
function administrator(store: MemoryConnector): MemoryStore {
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

/** `alreadyDeleted`: the record was deleted (with redactContent, not yet redacted) before this run, so the delete itself reports false. */
async function erase(
  entry: Entry,
  store: MemoryConnector,
  id: string,
  alreadyDeleted = false,
): Promise<VerifiableDeleteReceipt | undefined> {
  if (entry === "verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the E2 delete").toBe(
    !alreadyDeleted,
  );
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const liveOf = async (store: MemoryConnector, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );

describe("InMemoryMemoryStore: an erase leaves a record of unknown tenant alone (v3 F2)", () => {
  // (1) The only place left of the other organization's record is the logged snapshot, which carries no orgId.
  for (const entry of entries) {
    for (const shape of Object.keys(shapes) as Shape[]) {
      for (const kind of ["agent", "org"] as const) {
        it(`(1) ${entry}: another org's PLAIN-DELETED ${kind}-scope record that names the erased id by ${shape} keeps its entries`, async () => {
          const { store, options, storedLog } = open();
          const aIdentity = kind === "agent" ? { ...shared.a, agentId: "agent-a" } : shared.a,
            bIdentity = kind === "agent" ? { ...shared.b, agentId: "agent-a" } : shared.b;
          const viewA = createTenantScopedMemoryStore(store, aIdentity, options),
            viewB = createTenantScopedMemoryStore(store, bIdentity, options);
          const ana = await viewA.put({
            ...aIdentity,
            scope: kind,
            content: CONTENT,
            tags: [TAG],
            importance: 0.5,
          });
          const bo = await viewB.put({
            ...bIdentity,
            scope: kind,
            content: "Bo keeps a plain note",
            tags: [],
            importance: 0.5,
            metadata: shapes[shape](ana.id),
          });
          expect(await viewB.delete(bo.id), "fixture: Bo's plain delete").toBe(true);
          expect(
            await liveOf(store, bo.id),
            "fixture: Bo's record is not live (only its logged snapshot is left)",
          ).toBe("[]");
          const boBefore = entriesOf(await storedLog(), bo.id);
          expect(boBefore, "fixture: Bo's logged entry names Ana's id").toContain(ana.id);
          expect(boBefore, "fixture: Bo's delete was plain, no redaction").toContain(
            "record.delete",
          );

          const receipt = await erase(entry, store, ana.id);
          const log = await storedLog();
          expect
            .soft(
              entriesOf(log, bo.id),
              `an erase of Ana's record wrote the entries of another org's plain-deleted ${kind}-scope record`,
            )
            .toBe(boBefore);
          expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(
            CONTENT,
          );
          expect(
            receipt === undefined || receipt.found,
            "fixture: the erase found Ana's record",
          ).toBe(true);
        });
      }
    }
  }

  // (2) Fresh handle / crash between the delete and the redaction: the erased record is not live on the second run, and the new
  // handle does not hold the place the first one noted at the delete (see the comment at the top).
  for (const entry of entries) {
    for (const shape of Object.keys(shapes) as Shape[]) {
      it(`(2) ${entry}: a re-run on a fresh handle after a delete-without-redaction leaves a live other-org record (reused ids) that names the erased id by ${shape} as it was`, async () => {
        const { store, options } = open();
        const identityA = { ...shared.a, agentId: "agent-a" },
          identityB = { ...shared.b, agentId: "agent-a" };
        const viewA = createTenantScopedMemoryStore(store, identityA, options),
          viewB = createTenantScopedMemoryStore(store, identityB, options);
        const ana = await viewA.put({
          ...identityA,
          scope: "agent",
          content: CONTENT,
          tags: [TAG],
          importance: 0.5,
        });
        const bo = await viewB.put({
          ...identityB,
          scope: "agent",
          content: "Bo keeps a plain note",
          tags: [],
          importance: 0.5,
          metadata: shapes[shape](ana.id),
        });
        // The crash: Ana's record is deleted with redactContent, and the redaction has not run.
        expect(
          await store.delete(ana.id, { redactContent: true, ...admin }),
          "fixture: Ana's delete",
        ).toBe(true);
        expect(await liveOf(store, ana.id), "fixture: Ana's record is not live").toBe("[]");
        // The fresh handle: a new store over what the old one held (live records, links, blocks and the operation log).
        const fresh = new InMemoryMemoryStore(options);
        await fresh.importPortableState({
          records: await store.list(undefined, { allTenants: true }),
          blocks: await store.listBlocks(),
          links: await store.listLinks(),
          operations: await store.listOperations(),
        });
        expect(
          await liveOf(fresh, ana.id),
          "fixture: Ana's record is not live on the fresh handle",
        ).toBe("[]");
        const boEntriesBefore = entriesOf(await fresh.listOperations(), bo.id),
          boLiveBefore = await liveOf(fresh, bo.id);
        expect(boEntriesBefore, "fixture: Bo's entry names Ana's id on the fresh handle").toContain(
          ana.id,
        );
        expect(boLiveBefore, "fixture: Bo's record is live on the fresh handle").toContain(bo.id);
        expect(
          JSON.stringify(await fresh.listOperations()),
          "fixture: the delete-without-redaction left Ana's put entry holding her text",
        ).toContain(CONTENT);

        await erase(entry, fresh, ana.id, true);
        expect
          .soft(
            entriesOf(await fresh.listOperations(), bo.id),
            "a re-run erase on a fresh handle wrote a live other-org record's entries",
          )
          .toBe(boEntriesBefore);
        expect
          .soft(
            await liveOf(fresh, bo.id),
            "a re-run erase on a fresh handle changed a live other-org record",
          )
          .toBe(boLiveBefore);
        expect
          .soft(
            JSON.stringify(await fresh.listOperations()),
            "0537f419 V3 + f3235d83: the fresh handle holds no place for Ana's id, so her own entries are counted, never written",
          )
          .toContain(CONTENT);
      });
    }
  }

  // (3) A LIVE other-org record with reused agentId and sessionId that names the erased id by id only: not residual, not written.
  for (const entry of entries) {
    for (const shape of Object.keys(shapes) as Shape[]) {
      it(`(3) ${entry}: a live other-org record with reused agentId and sessionId that names the erased id by ${shape} is not residual and keeps its entries`, async () => {
        const { store, options, storedLog } = open();
        const identityA = { ...shared.a, ...sessionIds },
          identityB = { ...shared.b, ...sessionIds };
        const viewA = createTenantScopedMemoryStore(store, identityA, options),
          viewB = createTenantScopedMemoryStore(store, identityB, options);
        const ana = await viewA.put({
          ...identityA,
          scope: "session",
          content: CONTENT,
          tags: [TAG],
          importance: 0.5,
        });
        const bo = await viewB.put({
          ...identityB,
          scope: "session",
          content: "Bo keeps a plain note",
          tags: [],
          importance: 0.5,
          metadata: shapes[shape](ana.id),
        });
        const boEntriesBefore = entriesOf(await storedLog(), bo.id),
          boLiveBefore = await liveOf(store, bo.id);
        expect(boEntriesBefore, "fixture: Bo's entry names Ana's id").toContain(ana.id);
        expect(boLiveBefore, "fixture: Bo's record is live").toContain(bo.id);

        const receipt = await erase(entry, store, ana.id);
        const log = await storedLog();
        expect
          .soft(
            entriesOf(log, bo.id),
            "an erase of Ana's record wrote a live other-org record's entries (reused agentId and sessionId)",
          )
          .toBe(boEntriesBefore);
        expect
          .soft(
            await liveOf(store, bo.id),
            "an erase of Ana's record changed a live other-org record",
          )
          .toBe(boLiveBefore);
        if (receipt !== undefined)
          expect
            .soft(receipt, "an unknown-org id-only reference was counted against Ana's erase")
            .toMatchObject({ verified: true, auditContentResidual: false });
        expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(CONTENT);
      });
    }
  }

  // (4) Org-less on both sides. The public API's most faithful org-less construction: a store opened WITHOUT multi-tenant orgs (default
  // tenancy), records put through it with no orgId. InMemory has no reopen, so the erase runs on the same store through a fresh
  // administrator Proxy. At REL no fact erase exists, so the case is made to fail there through what REL does write: the fact's own
  // entry names the turn also by an id-only `cite: { memoryId, field }` in its metadata (the p1-1 shape), which REL's erase scrubs.
  const binding = { agentId: "agent-a", sessionId: "session-a" };
  const source = (turnId: string, turnIndex: number) => ({
    version: "omega-conversation-raw/v1",
    conversationId: "conv-1",
    sessionId: binding.sessionId,
    turnIndex,
    turnId,
    speaker: "ana",
    role: "user",
    coordinateSystem: "stored-record",
    originalSpan: { start: 0, end: 30 },
    participants: [{ id: "ana", name: "Ana" }],
  });
  const turn = (content: string) => ({
    ...binding,
    scope: "session" as const,
    kind: "episodic" as const,
    content,
    tags: ["conversation"],
    importance: 0.3,
    metadata: { source: source("t1", 0) },
  });
  const fact = (sourceRecordIds: readonly string[]) => ({
    ...binding,
    scope: "session" as const,
    kind: "semantic" as const,
    content: "Ana shared a contact detail",
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    metadata: {
      source: source("t1", 0),
      cite: { memoryId: sourceRecordIds[0], field: "summary" },
      fact: {
        version: "omega-conversation-fact/v1",
        canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", "F2_obj"]),
        subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
        subject: "Ana",
        relation: "shared",
        object: "F2_obj",
        assertionStatus: "asserted",
        negated: false,
        event: false,
        sourceRecordIds: [...sourceRecordIds],
        sourceTurnIds: sourceRecordIds.map((_, at) => `t${at + 1}`),
        sourceSpans: sourceRecordIds.map((recordId, at) => ({
          recordId,
          turnId: `t${at + 1}`,
          start: 0,
          end: 10,
          quote: "Ana shared",
        })),
        participants: [{ id: "ana", name: "Ana" }],
      },
    },
  });
  for (const entry of entries) {
    it(`(4) ${entry}: an org-less conversation fact naming an org-less erased turn stays live and byte-identical, and is counted (verified:false, v3.2 ruling A)`, async () => {
      const writer = open(false).store; // v3.1: the records are written org-less (default tenancy) and imported into a MULTI-TENANT store, where the erase runs: a single-org store matches them
      const t1 = await writer.put(turn(CONTENT));
      const f1 = await writer.put(fact([t1.id]));
      const { store, storedLog } = open();
      await store.importPortableState({
        records: await writer.list(undefined, { allTenants: true }),
        blocks: [],
        links: await writer.listLinks(),
        operations: await writer.listOperations(),
      });
      for (const record of [t1, f1])
        expect(JSON.stringify(record), "fixture: the record names no orgId").not.toContain("orgId");
      const factEntriesBefore = entriesOf(await storedLog(), f1.id),
        factLiveBefore = await liveOf(store, f1.id);
      expect(
        factEntriesBefore,
        "fixture: the fact's own entry names the erased turn's id",
      ).toContain(t1.id);
      expect(factLiveBefore, "fixture: the fact is live").toContain(f1.id);

      const receipt = await erase(entry, store, t1.id);
      const log = await storedLog();
      expect
        .soft(
          await liveOf(store, f1.id),
          "an erase of an org-less turn erased or changed an org-less fact (unknown org is not a match)",
        )
        .toBe(factLiveBefore);
      expect
        .soft(
          entriesOf(log, f1.id),
          "an erase of an org-less turn wrote an org-less fact's entries",
        )
        .toBe(factEntriesBefore);
      if (receipt !== undefined)
        expect
          .soft(
            receipt,
            "an org-less fact naming the erased turn in its scope by ids was not counted",
          )
          .toMatchObject({ verified: false });
      expect(
        JSON.stringify(log),
        "the erased turn's own entries still hold its text",
      ).not.toContain(CONTENT);
    });
  }

  // Positive controls: pass at REL and at HEAD.
  for (const entry of entries) {
    it(`positive control ${entry}: a same-org, same-scope record that names the erased id by sourceId is still scrubbed, and Ana's entries and text too`, async () => {
      const { store, options, storedLog } = open();
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options);
      const ana = await viewA.put({
        ...tenants.a,
        scope: "user",
        content: CONTENT,
        tags: [TAG],
        importance: 0.5,
      });
      const own = await viewA.put({
        ...tenants.a,
        scope: "user",
        content: "Ana's other note",
        tags: [],
        importance: 0.5,
        metadata: shapes.sourceId(ana.id),
      });
      expect(
        entriesOf(await storedLog(), own.id),
        "fixture: the same-org entry names Ana's id",
      ).toContain(ana.id);

      const receipt = await erase(entry, store, ana.id);
      const log = await storedLog();
      expect(
        entriesOf(log, own.id),
        "the erase left Ana's id in her own org's entry",
      ).not.toContain(ana.id);
      for (const text of [CONTENT, TAG])
        expect(JSON.stringify(log), "the erase left Ana's text in the log").not.toContain(text);
      if (receipt !== undefined)
        expect(receipt, "the same-org erase did not verify").toMatchObject({
          verified: true,
          auditContentResidual: false,
        });
    });

    it(`positive control ${entry}: a clean erase with nothing referencing the id verifies`, async () => {
      const { store, options, storedLog } = open();
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options);
      const ana = await viewA.put({
        ...tenants.a,
        scope: "user",
        content: CONTENT,
        tags: [TAG],
        importance: 0.5,
      });
      await viewA.put({
        ...tenants.a,
        scope: "user",
        content: "An unrelated note",
        tags: [],
        importance: 0.5,
      });
      const receipt = await erase(entry, store, ana.id);
      const log = await storedLog();
      for (const text of [CONTENT, TAG])
        expect(JSON.stringify(log), "the erase left Ana's text in the log").not.toContain(text);
      if (receipt !== undefined)
        expect(receipt, "a clean erase did not verify").toMatchObject({
          verified: true,
          auditContentResidual: false,
        });
    });
  }

  // Positive control P1-10: there is no fact erase at REL, so this fails there (expected). E2 has no fact erase by design, so E1 only.
  it("positive control P1-10: verifiablyDeleteMemory erases an org-a derived fact of the erased turn in the same org and scope", async () => {
    const { store, options } = open();
    const identityA = { ...tenants.a, ...sessionIds };
    const viewA = createTenantScopedMemoryStore(store, identityA, options);
    const withOrg = (input: ReturnType<typeof turn>) => ({ ...identityA, ...input });
    const t1 = await viewA.put(withOrg(turn(CONTENT)));
    const f1 = await viewA.put(withOrg(fact([t1.id]) as never) as never);
    expect(await liveOf(store, f1.id), "fixture: the fact is live").toContain(f1.id);
    const receipt = await erase("verifiablyDeleteMemory", store, t1.id);
    expect(
      await liveOf(store, f1.id),
      "DEFECT P1-10: the same-org same-scope derived fact survived the erase",
    ).toBe("[]");
    expect(receipt, "the receipt did not verify").toMatchObject({ verified: true });
  });
});
