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

// v3 F2 (RED) on SQLite. Evidence class: deterministic fixtures, public entry points only, no model, no network.
// Rule under test: a logged operation snapshot carries no orgId, so an org-unknown snapshot is NOT a match for another tenant's
// erase. An administrator's erase of org-a's record must not rewrite, and must not count as residual, another org's entries that only
// name the erased id (by sourceId / targetId / memoryId+field), whether that record is gone (only a snapshot is left), whether the
// erase runs on a fresh handle (crash between delete and redaction, or a re-run), or whether the identities are org-less.
// Two admin entry points are exercised for every case: (E1) verifiablyDeleteMemory(administrator(store), id) and (E2) store.delete(id,
// { redactContent, allTenants, actor }) followed by store.redactMemoryOperations(id, { includeLinks: true }); E2 returns no receipt.

const CONTENT = "Ana F2_CANARY_1 private note";
const TAG = "F2_CANARY_2";
const FACT_OBJECT = "F2_CANARY_fact_object_ana_contact_5513";
// org-b reuses org-a's ownerId: the organization is the only id that tells the two tenants apart (a logged snapshot omits it).
const tenants = {
  a: { orgId: "org-a", ownerId: "owner-a" },
  b: { orgId: "org-b", ownerId: "owner-a" },
};
const multi = { tenancy: "multi-tenant" as const };

const shapes = {
  sourceId: (id: string) => ({ edge: { sourceId: id, kind: "supports" } }),
  targetId: (id: string) => ({ edge: { targetId: id, kind: "supports" } }),
  memoryIdField: (id: string) => ({ cite: { memoryId: id, field: "summary" } }),
} as const;
type Shape = keyof typeof shapes;
type Entry = "verifiablyDeleteMemory" | "delete+redactMemoryOperations";
const entries: readonly Entry[] = ["verifiablyDeleteMemory", "delete+redactMemoryOperations"];
const shapeNames = Object.keys(shapes) as Shape[];

const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed by the test */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type Options = { tenancy?: "multi-tenant" };
async function openAt(path: string, options: Options): Promise<SqliteMemoryStore> {
  const store = await SqliteMemoryStore.open(path, options);
  stores.push(store);
  return store;
}
async function open(options: Options = multi) {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69hf-f2-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const store = await openAt(path, options);
  /** The operation log as stored: the rows of omega_memory_operations, read back through a FRESH handle on the same database. */
  const storedLog = async (): Promise<MemoryOperation[]> => {
    const fresh = await SqliteMemoryStore.open(path, options);
    try {
      return await fresh.listOperations();
    } finally {
      fresh.close();
    }
  };
  const reopen = () => openAt(path, options);
  return { store, path, options, storedLog, reopen };
}

function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, {
            ...opts,
            allTenants: true,
            actor: { userId: "fixture-administrator" },
          });
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value;
    },
  });
}

const adminOpts = {
  redactContent: true,
  allTenants: true,
  actor: { userId: "fixture-administrator" },
} as const;

async function erase(entry: Entry, store: SqliteMemoryStore, id: string, alreadyDeleted = false) {
  if (entry === "verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
  const deleted = await store.delete(id, adminOpts);
  if (!alreadyDeleted) expect(deleted, "fixture: the delete of the erased record took").toBe(true);
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const liveJson = async (store: SqliteMemoryStore): Promise<string> =>
  JSON.stringify(await store.list(undefined, { allTenants: true }));
const live = async (store: SqliteMemoryStore, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );

const agentA = { ...tenants.a, agentId: "agent-a" };
const sessionA = { ...agentA, sessionId: "session-a" };
const agentB = { ...tenants.b, agentId: "agent-a" }; // org-b reuses org-a's agentId
const sessionB = { ...agentB, sessionId: "session-a" }; // and org-a's sessionId
const T = { timeout: 60_000 };

describe("SqliteMemoryStore: an org-unknown snapshot is not another org's match for an administrator's erase (v3 F2)", () => {
  // (1) NON-LIVE other-org records: only the logged snapshot (no orgId) is left.
  for (const entry of entries) {
    for (const shape of shapeNames) {
      for (const where of ["agent-scope with the reused agentId", "org-scope"] as const) {
        it(
          `case 1 ${entry}: a PLAIN-deleted org-b ${where} record naming the erased id by ${shape} keeps its entries`,
          T,
          async () => {
            const { store, storedLog } = await open();
            const viewA = createTenantScopedMemoryStore(store, agentA, multi);
            const viewB = createTenantScopedMemoryStore(
              store,
              where === "org-scope" ? tenants.b : agentB,
              multi,
            ); // the identity that can read the record back
            const ana = await viewA.put({
              ...agentA,
              scope: "agent",
              content: CONTENT,
              tags: [TAG],
              importance: 0.5,
            });
            const bo =
              where === "org-scope"
                ? await viewB.put({
                    ...tenants.b,
                    scope: "org",
                    content: "Bo keeps a plain org note",
                    tags: [],
                    importance: 0.5,
                    metadata: shapes[shape](ana.id),
                  })
                : await viewB.put({
                    ...agentB,
                    scope: "agent",
                    content: "Bo keeps a plain agent note",
                    tags: [],
                    importance: 0.5,
                    metadata: shapes[shape](ana.id),
                  });
            expect(
              await viewB.delete(bo.id),
              "fixture: Bo's plain delete took (no redactContent)",
            ).toBe(true);
            expect(
              await live(store, bo.id),
              "fixture: Bo's record is not live (only the snapshot is left)",
            ).toBe("[]");
            const boBefore = entriesOf(await storedLog(), bo.id);
            expect(boBefore, "fixture: Bo's remaining entries name Ana's id").toContain(ana.id);
            expect(
              boBefore,
              "fixture: Bo's entries carry no orgId of Bo's own live record",
            ).not.toContain('"orgId":"org-b"');

            const receipt = await erase(entry, store, ana.id);
            const log = await storedLog();
            expect
              .soft(
                entriesOf(log, bo.id),
                "an erase of Ana's record wrote the entries of a non-live org-b record (org unknown in the snapshot)",
              )
              .toBe(boBefore);
            if (receipt !== undefined)
              expect
                .soft(
                  receipt,
                  where === "org-scope"
                    ? "an org-scope snapshot is not in the erased agent-scope record's scope: it is not counted"
                    : "an org-unknown snapshot naming Ana's id in her scope by ids was not counted (v3.2 ruling A)",
                )
                .toMatchObject(
                  where === "org-scope"
                    ? { verified: true, auditContentResidual: false }
                    : { verified: false, auditContentResidual: true },
                );
            for (const text of [CONTENT, TAG])
              expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(
                text,
              );
          },
        );
      }
    }
  }

  // (2) FRESH HANDLE / crash: the record is deleted (redactContent) but not yet redacted; the erase runs again on a fresh handle.
  for (const entry of entries) {
    for (const shape of shapeNames) {
      it(
        `case 2 ${entry}: after a delete without redaction, an erase on a fresh handle leaves a live org-b record naming the id by ${shape}`,
        T,
        async () => {
          const { store, storedLog, reopen } = await open();
          const viewA = createTenantScopedMemoryStore(store, agentA, multi);
          const ana = await viewA.put({
            ...agentA,
            scope: "agent",
            content: CONTENT,
            tags: [TAG],
            importance: 0.5,
          });
          const bo = await createTenantScopedMemoryStore(store, agentB, multi).put({
            ...agentB,
            scope: "agent",
            content: "Bo keeps a plain agent note",
            tags: [],
            importance: 0.5,
            metadata: shapes[shape](ana.id),
          });
          expect(
            await store.delete(ana.id, adminOpts),
            "fixture: Ana's delete took (the crash point: no redaction yet)",
          ).toBe(true);
          const fresh = await reopen();
          const boBefore = entriesOf(await storedLog(), bo.id),
            liveBefore = await live(fresh, bo.id);
          expect(boBefore, "fixture: Bo's entry names Ana's id").toContain(ana.id);
          expect(liveBefore, "fixture: Bo's record is live with org-b").toContain(
            '"orgId":"org-b"',
          );
          expect(liveBefore, "fixture: Bo's live record names Ana's id").toContain(ana.id);

          const receipt = await erase(entry, fresh, ana.id, true);
          const log = await storedLog();
          expect
            .soft(
              entriesOf(log, bo.id),
              "an erase on a fresh handle wrote the entries of a live org-b record",
            )
            .toBe(boBefore);
          expect
            .soft(
              await live(fresh, bo.id),
              "an erase on a fresh handle changed a live org-b record",
            )
            .toBe(liveBefore);
          if (receipt !== undefined)
            expect
              .soft(receipt, "an org-b reference kept the re-run erase unverified")
              .toMatchObject({ verified: true, auditContentResidual: false });
          for (const text of [CONTENT, TAG])
            expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(
              text,
            );
        },
      );
    }
  }

  // (3) LIVE other-org record with reused agentId and sessionId naming the erased id by id only.
  for (const entry of entries) {
    for (const shape of shapeNames) {
      it(
        `case 3 ${entry}: a live org-b record with reused agentId and sessionId naming the id by ${shape} is neither written nor counted`,
        T,
        async () => {
          const { store, storedLog } = await open();
          const viewA = createTenantScopedMemoryStore(store, sessionA, multi);
          const ana = await viewA.put({
            ...sessionA,
            scope: "session",
            content: CONTENT,
            tags: [TAG],
            importance: 0.5,
          });
          const bo = await createTenantScopedMemoryStore(store, sessionB, multi).put({
            ...sessionB,
            scope: "session",
            content: "Bo keeps a plain session note",
            tags: [],
            importance: 0.5,
            metadata: shapes[shape](ana.id),
          });
          const boBefore = entriesOf(await storedLog(), bo.id),
            liveBefore = await live(store, bo.id);
          expect(boBefore, "fixture: Bo's entry names Ana's id").toContain(ana.id);
          expect(
            liveBefore,
            "fixture: Bo's live record is org-b with the reused agentId and sessionId",
          ).toMatch(
            /"orgId":"org-b"[^]*"agentId":"agent-a"|"agentId":"agent-a"[^]*"orgId":"org-b"/,
          );
          expect(liveBefore, "fixture: Bo's live record has the reused sessionId").toContain(
            '"sessionId":"session-a"',
          );

          const receipt = await erase(entry, store, ana.id);
          const log = await storedLog();
          expect
            .soft(
              entriesOf(log, bo.id),
              "an erase of Ana's record wrote the entries of a live org-b record with reused ids",
            )
            .toBe(boBefore);
          expect
            .soft(await live(store, bo.id), "an erase of Ana's record changed a live org-b record")
            .toBe(liveBefore);
          if (receipt !== undefined)
            expect
              .soft(receipt, "an org-b id-only reference counted as residual against Ana's erase")
              .toMatchObject({ verified: true, auditContentResidual: false });
          for (const text of [CONTENT, TAG])
            expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(
              text,
            );
        },
      );
    }
  }

  // (4) Org-less identities. The most faithful construction the public API allows: a store opened WITHOUT multi-tenant options (the
  // default single-org tenancy, where a record may name no orgId), records put with no orgId, the handle closed and reopened fresh.
  // The erased turn and the fact are both org-less, so neither side's org is known; the fact must stay live and uncounted.
  const source = (turnId: string, turnIndex: number) => ({
    version: "omega-conversation-raw/v1",
    conversationId: "conv-1",
    sessionId: "session-a",
    turnIndex,
    turnId,
    speaker: "ana",
    role: "user",
    coordinateSystem: "stored-record",
    originalSpan: { start: 0, end: 30 },
    participants: [{ id: "ana", name: "Ana" }],
  });
  const turnRecord = () => ({
    agentId: "agent-a",
    sessionId: "session-a",
    scope: "session" as const,
    kind: "episodic" as const,
    content: "Ana shared her F2_CANARY_1 contact detail for the trip",
    tags: ["conversation", TAG],
    importance: 0.3,
    metadata: { source: source("t1", 0) },
  });
  const factRecord = (turnRecordId: string) => ({
    agentId: "agent-a",
    sessionId: "session-a",
    scope: "session" as const,
    kind: "semantic" as const,
    content: "Ana shared a contact detail",
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    // REL writes no fact erase and does not scrub sourceRecordIds, so to make the case fail at REL through what REL does write, the
    // fact's writer-supplied metadata also names the turn by the P1-1 id-only shape (edge.sourceId); the fact's own entry then names it.
    metadata: {
      source: source("t1", 0),
      edge: { sourceId: turnRecordId, kind: "derived-from" },
      fact: {
        version: "omega-conversation-fact/v1",
        canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", FACT_OBJECT]),
        subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
        subject: "Ana",
        relation: "shared",
        object: FACT_OBJECT,
        assertionStatus: "asserted",
        negated: false,
        event: false,
        sourceRecordIds: [turnRecordId],
        sourceTurnIds: ["t1"],
        sourceSpans: [
          { recordId: turnRecordId, turnId: "t1", start: 0, end: 10, quote: "Ana shared" },
        ],
        participants: [{ id: "ana", name: "Ana" }],
      },
    },
  });
  for (const entry of entries) {
    it(
      `case 4 ${entry}: an org-less conversation fact naming an org-less turn stays live, as it is, and uncounted`,
      T,
      async () => {
        const { store, path, storedLog } = await open({});
        const turnSaved = await store.put(turnRecord());
        const factSaved = await store.put(factRecord(turnSaved.id));
        store.close();
        const fresh = await openAt(path, multi); // reopened MULTI-TENANT for the erase (v3.1: a single-org store matches org-less records)
        const factBefore = entriesOf(await storedLog(), factSaved.id),
          factLiveBefore = await live(fresh, factSaved.id);
        expect(
          factBefore,
          "fixture: the fact's own entry names the turn's id by sourceRecordIds",
        ).toContain(`"sourceRecordIds":["${turnSaved.id}"]`);
        expect(
          factBefore,
          "fixture: the fact's own entry names the turn's id by edge.sourceId",
        ).toContain(`"sourceId":"${turnSaved.id}"`);
        expect(factLiveBefore, "fixture: the fact is live and org-less").not.toContain('"orgId"');
        expect(factLiveBefore, "fixture: the fact is live").toContain(factSaved.id);
        expect(
          await live(fresh, turnSaved.id),
          "fixture: the turn is live and org-less",
        ).not.toContain('"orgId"');

        const receipt = await erase(entry, fresh, turnSaved.id);
        const log = await storedLog();
        expect
          .soft(
            entriesOf(log, factSaved.id),
            "an erase of an org-less turn wrote the entries of an org-less conversation fact",
          )
          .toBe(factBefore);
        expect
          .soft(
            await live(fresh, factSaved.id),
            "an erase of an org-less turn changed or removed the org-less conversation fact",
          )
          .toBe(factLiveBefore);
        if (receipt !== undefined)
          expect
            .soft(
              receipt,
              "an org-less fact naming the turn in its scope by ids was not counted (v3.2 ruling A)",
            )
            .toMatchObject({ verified: false });
        expect(
          JSON.stringify(log),
          "the erased turn's own entries still hold its text",
        ).not.toContain("F2_CANARY_1");
      },
    );
  }

  // Positive controls: these must PASS at REL and at HEAD.
  for (const entry of entries) {
    it(
      `positive control ${entry}: a same-org, same-scope record naming the erased id by sourceId is still scrubbed, and Ana's text is gone`,
      T,
      async () => {
        const { store, storedLog } = await open();
        const viewA = createTenantScopedMemoryStore(store, agentA, multi);
        const ana = await viewA.put({
          ...agentA,
          scope: "agent",
          content: CONTENT,
          tags: [TAG],
          importance: 0.5,
        });
        const own = await viewA.put({
          ...agentA,
          scope: "agent",
          content: "Ana's other note",
          tags: [],
          importance: 0.5,
          metadata: shapes.sourceId(ana.id),
        });
        expect(
          entriesOf(await storedLog(), own.id),
          "fixture: the same-org entry names the erased id",
        ).toContain(ana.id);

        const receipt = await erase(entry, store, ana.id);
        const log = await storedLog();
        expect(
          entriesOf(log, own.id),
          "the erase left Ana's id in her own org's entry",
        ).not.toContain(ana.id);
        for (const text of [CONTENT, TAG])
          expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(text);
        if (receipt !== undefined)
          expect(receipt, "the legitimate same-org erase did not verify").toMatchObject({
            verified: true,
          });
      },
    );

    it(
      `positive control ${entry}: a clean erase with nothing referencing the id verifies`,
      T,
      async () => {
        const { store, storedLog } = await open();
        const viewA = createTenantScopedMemoryStore(store, agentA, multi);
        const ana = await viewA.put({
          ...agentA,
          scope: "agent",
          content: CONTENT,
          tags: [TAG],
          importance: 0.5,
        });
        const receipt = await erase(entry, store, ana.id);
        const log = await storedLog();
        for (const text of [CONTENT, TAG])
          expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(text);
        if (receipt !== undefined)
          expect(receipt, "a clean erase did not verify").toMatchObject({
            verified: true,
            auditContentResidual: false,
          });
      },
    );
  }

  // At HEAD only (there is no P1-10 at REL, so this fails there by design). Entry E1 only: the derived-fact cascade lives in verifiablyDeleteMemory;
  // the raw delete+redactMemoryOperations pair is a store primitive with no derived-record walk.
  it(
    `positive control P1-10 verifiablyDeleteMemory: an org-a derived fact of the erased turn in the same org and scope is erased`,
    T,
    async () => {
      const { store } = await open();
      const sess = { ...sessionA };
      const viewA = createTenantScopedMemoryStore(store, sess, multi);
      const t1 = await viewA.put({ ...turnRecord(), ...sess });
      const fact = await viewA.put({ ...factRecord(t1.id), ...sess });
      expect(await live(store, fact.id), "fixture: the org-a fact is live").toContain(fact.id);
      const receipt = await erase("verifiablyDeleteMemory", store, t1.id);
      expect(
        await live(store, fact.id),
        "the same-org derived fact is still live after the turn's erase",
      ).toBe("[]");
      expect(
        await liveJson(store),
        "the erased turn's text is still in a live record",
      ).not.toContain("F2_CANARY_1");
      expect(receipt, "the erase of a turn with a derived fact did not verify").toMatchObject({
        verified: true,
      });
    },
  );
});
