import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type VerifiableDeleteReceipt } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  type MemoryConnector,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3 F2 (RED), FileMemoryStore with encryption:false, multi-tenant. Evidence class: deterministic fixtures, public entry points only.
// Rule under test: a logged operation snapshot carries no orgId, so when either side of an id-only reference has an unknown organization the
// erase must not rewrite the other record's entries, must not erase the other record, and must not count it as a residual. Only a record whose
// organization is KNOWN to equal the erased record's organization (and whose scope matches) is the erased record's own.
// Two admin entry points, both required for every case: E1 verifiablyDeleteMemory(administrator(store), id), E2 store.delete(redactContent,
// allTenants) followed by store.redactMemoryOperations(id, { includeLinks: true }). E2 returns no receipt.
// "Byte-identical": the other record's op-log entries (and, for a live record, the record itself) read back through a FRESH FileMemoryStore
// handle on the same file, as JSON, are equal before and after the erase. Messages are value-free.

const CONTENT = "Ana F2_CANARY_1 private note";
const TAG = "F2_CANARY_2";
// org-b reuses org-a's ownerId: the organization is the only id that tells the two tenants apart (a logged snapshot omits it).
const tenants = {
  a: { orgId: "org-a", ownerId: "owner-a" },
  b: { orgId: "org-b", ownerId: "owner-a" },
};
const shapes = {
  sourceId: (id: string) => ({ edge: { sourceId: id, kind: "supports" } }),
  targetId: (id: string) => ({ edge: { targetId: id, kind: "supports" } }),
  memoryIdField: (id: string) => ({ cite: { memoryId: id, field: "summary" } }),
} as const;
type Shape = keyof typeof shapes;
const shapeNames = Object.keys(shapes) as Shape[];
type Entry = "verifiablyDeleteMemory" | "delete+redactMemoryOperations";
const entries = ["verifiablyDeleteMemory", "delete+redactMemoryOperations"] as const;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const multiOptions = { tenancy: "multi-tenant" as const, encryption: false as const };
const orgLessOptions = { encryption: false as const }; // the default (single-org) tenancy: a record may name no orgId

async function tempFile() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69hf-f2-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}
const fresh = (file: string, options: typeof multiOptions | typeof orgLessOptions) =>
  new FileMemoryStore(file, options as never);
async function open() {
  const file = await tempFile();
  const store = fresh(file, multiOptions);
  const storedLog = async (): Promise<MemoryOperation[]> =>
    fresh(file, multiOptions).listOperations();
  const storedRecords = async () => fresh(file, multiOptions).list(undefined, { allTenants: true });
  return { file, store, storedLog, storedRecords };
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

/** Runs one admin entry point. `alreadyDeleted`: the record was deleted earlier (a re-run), so the delete itself is not required to report true. */
async function erase(
  entry: Entry,
  store: MemoryConnector,
  id: string,
  alreadyDeleted = false,
): Promise<VerifiableDeleteReceipt | undefined> {
  if (entry === "verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
  const deleted = await store.delete(id, {
    redactContent: true,
    allTenants: true,
    actor: { userId: "fixture-administrator" },
  });
  if (!alreadyDeleted) expect(deleted, "fixture: E2 delete of the erased record").toBe(true);
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const recordOf = (records: readonly { id: string }[], id: string): string =>
  JSON.stringify(records.find((record) => record.id === id) ?? null);

// ---- case 1: non-live other-org records (their only place is a logged snapshot) ----
const nonLive = {
  "agent-scope record with the reused agentId": {
    scope: "agent" as const,
    identity: { ...tenants.b, agentId: "agent-a" },
  },
  "org-scope record of org-b": { scope: "org" as const, identity: tenants.b },
};

for (const entry of entries) {
  describe(`file plain, ${entry}`, () => {
    for (const [where, placed] of Object.entries(nonLive)) {
      for (const shape of shapeNames) {
        it(`case 1: a plain-deleted ${where} naming the erased id by ${shape} keeps its entries byte-identical`, async () => {
          const { store, storedLog } = await open();
          const ana = await createTenantScopedMemoryStore(
            store,
            { ...tenants.a, agentId: "agent-a" },
            multiOptions,
          ).put({
            ...tenants.a,
            agentId: "agent-a",
            scope: "agent",
            content: CONTENT,
            tags: [TAG],
            importance: 0.5,
          });
          const viewB = createTenantScopedMemoryStore(store, placed.identity, multiOptions);
          const bo = await viewB.put({
            ...placed.identity,
            scope: placed.scope,
            content: "Bo keeps a plain note",
            tags: [],
            importance: 0.5,
            metadata: shapes[shape](ana.id),
          });
          expect(await viewB.delete(bo.id), "fixture: org-b's record is plain-deleted").toBe(true);
          const boBefore = entriesOf(await storedLog(), bo.id);
          expect(boBefore, "fixture: org-b's logged snapshot names org-a's id").toContain(ana.id);
          expect(
            (await store.list(undefined, { allTenants: true })).some(
              (record) => record.id === bo.id,
            ),
            "fixture: org-b's record is not live",
          ).toBe(false);

          const receipt = await erase(entry, store, ana.id);
          const log = await storedLog();
          expect
            .soft(
              entriesOf(log, bo.id),
              "the erase rewrote a non-live org-b record's op entries (organization unknown on the snapshot)",
            )
            .toBe(boBefore);
          if (receipt !== undefined)
            expect
              .soft(
                receipt,
                placed.scope === "agent"
                  ? "org-b's snapshot has an unknown org and the same scope and agent id: it is counted and the erase is unverified (v3.2 ruling A)"
                  : "an org-scope snapshot is not in the erased agent-scope record's scope: it is not counted",
              )
              .toMatchObject(
                placed.scope === "agent"
                  ? { verified: false, auditContentResidual: true }
                  : { verified: true, auditContentResidual: false },
              );
          for (const text of [CONTENT, TAG])
            expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(
              text,
            );
        });
      }
    }

    // ---- case 2: a fresh handle / crash between the delete and the redaction ----
    for (const shape of shapeNames) {
      it(`case 2: a re-run of the erase on a fresh handle leaves a live org-b record naming the erased id by ${shape} byte-identical`, async () => {
        const { file, store, storedLog, storedRecords } = await open();
        const agentA = { ...tenants.a, agentId: "agent-a" },
          agentB = { ...tenants.b, agentId: "agent-a" };
        const ana = await createTenantScopedMemoryStore(store, agentA, multiOptions).put({
          ...agentA,
          scope: "agent",
          content: CONTENT,
          tags: [TAG],
          importance: 0.5,
        });
        const bo = await createTenantScopedMemoryStore(store, agentB, multiOptions).put({
          ...agentB,
          scope: "agent",
          content: "Bo keeps a live note",
          tags: [],
          importance: 0.5,
          metadata: shapes[shape](ana.id),
        });
        // The crash: Ana's record is deleted with redactContent, but nothing was redacted yet.
        expect(
          await store.delete(ana.id, {
            redactContent: true,
            allTenants: true,
            actor: { userId: "fixture-administrator" },
          }),
          "fixture: Ana's record deleted, no redaction yet",
        ).toBe(true);
        const boLogBefore = entriesOf(await storedLog(), bo.id),
          boRecordBefore = recordOf(await storedRecords(), bo.id);
        expect(boLogBefore, "fixture: org-b's entry names Ana's id").toContain(ana.id);
        expect(boRecordBefore, "fixture: org-b's record is live").not.toBe("null");

        const handle2 = fresh(file, multiOptions); // the re-run, on a fresh handle on the same file
        await erase(entry, handle2, ana.id, true);
        expect
          .soft(
            entriesOf(await storedLog(), bo.id),
            "the re-run on a fresh handle rewrote a live org-b record's op entries",
          )
          .toBe(boLogBefore);
        expect
          .soft(
            recordOf(await storedRecords(), bo.id),
            "the re-run on a fresh handle changed a live org-b record",
          )
          .toBe(boRecordBefore);
        for (const text of [CONTENT, TAG])
          expect(
            JSON.stringify(await storedLog()),
            "Ana's own entries still hold her text",
          ).not.toContain(text);
      });
    }

    // ---- case 3: a LIVE other-org record with reused ids: unknown organization is not a residual ----
    for (const shape of shapeNames) {
      it(`case 3: a live org-b record with the reused agentId and sessionId naming the erased id by ${shape} is neither rewritten nor counted`, async () => {
        const { store, storedLog, storedRecords } = await open();
        const sessA = { ...tenants.a, agentId: "agent-a", sessionId: "session-a" },
          sessB = { ...tenants.b, agentId: "agent-a", sessionId: "session-a" };
        const ana = await createTenantScopedMemoryStore(store, sessA, multiOptions).put({
          ...sessA,
          scope: "session",
          content: CONTENT,
          tags: [TAG],
          importance: 0.5,
        });
        const bo = await createTenantScopedMemoryStore(store, sessB, multiOptions).put({
          ...sessB,
          scope: "session",
          content: "Bo keeps a live note",
          tags: [],
          importance: 0.5,
          metadata: shapes[shape](ana.id),
        });
        const boLogBefore = entriesOf(await storedLog(), bo.id),
          boRecordBefore = recordOf(await storedRecords(), bo.id);
        expect(boLogBefore, "fixture: org-b's entry names Ana's id").toContain(ana.id);
        expect(boRecordBefore, "fixture: org-b's record is live").not.toBe("null");

        const receipt = await erase(entry, store, ana.id);
        expect
          .soft(
            entriesOf(await storedLog(), bo.id),
            "the erase rewrote a live org-b record's op entries",
          )
          .toBe(boLogBefore);
        expect
          .soft(recordOf(await storedRecords(), bo.id), "the erase changed a live org-b record")
          .toBe(boRecordBefore);
        if (receipt !== undefined)
          expect
            .soft(
              receipt,
              "an unknown-organization id-only reference was counted against org-a's erase",
            )
            .toMatchObject({ verified: true, auditContentResidual: false });
        for (const text of [CONTENT, TAG])
          expect(
            JSON.stringify(await storedLog()),
            "Ana's own entries still hold her text",
          ).not.toContain(text);
      });
    }

    // ---- case 4: an org-less conversation fact and an org-less erased turn ----
    // Most faithful org-less construction the public API allows: a FileMemoryStore with the default (single-org) tenancy accepts records that name no
    // orgId, so both the turn and the fact are put there with no orgId at all, then the file is reopened as a fresh handle (still org-less) for the
    // erase. The fact reuses the turn's ownerId, agentId and sessionId exactly (the ids org-b's fact would reuse), so the only thing that tells the two apart is the organization, which neither names (unknown).
    it("case 4: an org-less conversation fact naming the erased org-less turn stays live and byte-identical, and is counted (verified:false, v3.2 ruling A)", async () => {
      const file = await tempFile();
      const writer = fresh(file, orgLessOptions);
      const turnBinding = { ownerId: "owner-a", agentId: "agent-a", sessionId: "session-a" },
        factBinding = turnBinding;
      const t1 = await writer.put(turn(turnBinding, "t1", 0, CONTENT, [TAG]) as never);
      // REL's op-log reach reads the id-only reference shapes (sourceId / targetId / memoryId+field), not metadata.fact.sourceRecordIds, so the fact also
      // carries an edge.sourceId naming the turn: that is what REL writes into the fact's own entry, and what makes the case fail there.
      const factInput = fact(factBinding, [t1.id], "F2_fact_object_kept", "shared");
      const fct = await writer.put({
        ...factInput,
        metadata: { ...factInput.metadata, ...shapes.sourceId(t1.id) },
      } as never);
      expect(t1.orgId ?? null, "fixture: the turn names no orgId").toBeNull();
      expect(fct.orgId ?? null, "fixture: the fact names no orgId").toBeNull();
      const handle = fresh(file, multiOptions); // a fresh handle: nothing of the writer's memory survives; reopened MULTI-TENANT (v3.1: a single-org store matches org-less records)
      const logOf = async () => fresh(file, orgLessOptions).listOperations();
      const recordsOf = async () =>
        fresh(file, orgLessOptions).list(undefined, { allTenants: true });
      const factLogBefore = entriesOf(await logOf(), fct.id),
        factRecordBefore = recordOf(await recordsOf(), fct.id);
      expect(factLogBefore, "fixture: the fact's own entry names the erased turn's id").toContain(
        t1.id,
      );
      expect(factRecordBefore, "fixture: the fact is live").not.toBe("null");

      const receipt = await erase(entry, handle, t1.id);
      expect
        .soft(entriesOf(await logOf(), fct.id), "the erase rewrote an org-less fact's op entries")
        .toBe(factLogBefore);
      expect
        .soft(recordOf(await recordsOf(), fct.id), "the erase changed or erased an org-less fact")
        .toBe(factRecordBefore);
      if (receipt !== undefined)
        expect
          .soft(receipt, "an org-less fact in the erased turn's scope by ids was not counted")
          .toMatchObject({ verified: false });
      for (const text of [CONTENT, TAG])
        expect(
          JSON.stringify(await logOf()),
          "the turn's own entries still hold its text",
        ).not.toContain(text);
    });

    // ---- positive controls (must pass at REL and at HEAD) ----
    // A LIVE same-org record whose metadata names the erased id keeps the id in the stored document (live record data, which an erase does not
    // rewrite), so E1's receipt is verified:false for that fixture at REL and at HEAD alike. The live variant therefore asserts the scrub only; the
    // plain-deleted variant (the record's only place is its logged snapshot, so the erase does not write it) asserts the entry is left as it is AND counts it: verified:false (v3.2 resid-C).
    for (const live of [true, false]) {
      it(
        live
          ? "positive control: a same-org live record naming the erased id by sourceId is still scrubbed, Ana's own text goes"
          : "a same-org plain-deleted record has only a logged snapshot with no orgId: its entries are left as they are (writes stay live-to-live), Ana's own text goes, and the receipt counts the peer's entry (verified:false)",
        async () => {
          const { store, storedLog } = await open();
          const sessA = { ...tenants.a, agentId: "agent-a", sessionId: "session-a" };
          const view = createTenantScopedMemoryStore(store, sessA, multiOptions);
          const ana = await view.put({
            ...sessA,
            scope: "session",
            content: CONTENT,
            tags: [TAG],
            importance: 0.5,
          });
          const own = await view.put({
            ...sessA,
            scope: "session",
            content: "Ana's other note",
            tags: [],
            importance: 0.5,
            metadata: shapes.sourceId(ana.id),
          });
          if (!live)
            expect(await view.delete(own.id), "fixture: the same-org record is plain-deleted").toBe(
              true,
            );
          const ownBefore = entriesOf(await storedLog(), own.id);
          expect(ownBefore, "fixture: the same-org entry names the id").toContain(ana.id);

          const receipt = await erase(entry, store, ana.id);
          const log = await storedLog();
          if (live)
            expect(
              entriesOf(log, own.id),
              "the erase left the erased id in a same-org, same-scope entry",
            ).not.toContain(ana.id);
          else
            expect(
              entriesOf(log, own.id),
              "the erase wrote an entry whose only place is a snapshot with no orgId",
            ).toBe(ownBefore); // the unplaced entry is not written: the same bytes as an other org's plain-deleted record in case 1
          for (const text of [CONTENT, TAG])
            expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(
              text,
            );
          if (receipt !== undefined && !live)
            expect(
              receipt,
              "the receipt read verified:true while a same-org plain-deleted peer's entry keeps the erased id",
            ).toMatchObject({ verified: false });
        },
      );
    }

    it("positive control: a clean erase with nothing referencing it verifies", async () => {
      const { store, storedLog } = await open();
      const view = createTenantScopedMemoryStore(store, tenants.a, multiOptions);
      const ana = await view.put({
        ...tenants.a,
        scope: "user",
        content: CONTENT,
        tags: [TAG],
        importance: 0.5,
      });
      const receipt = await erase(entry, store, ana.id);
      for (const text of [CONTENT, TAG])
        expect(
          JSON.stringify(await storedLog()),
          "Ana's own entries still hold her text",
        ).not.toContain(text);
      if (receipt !== undefined)
        expect(receipt, "a clean erase did not verify").toMatchObject({
          verified: true,
          auditContentResidual: false,
        });
    });

    // HEAD only: there is no P1-10 at the release Core, so this one is expected to fail there.
    // E2 (delete + redactMemoryOperations) has no fact erase at all, only verifiablyDeleteMemory reaches facts, so this control is E1 only.
    (entry === "verifiablyDeleteMemory" ? it : it.skip)(
      "positive control P1-10: an org-a derived fact of the erased turn in the same org and scope is erased",
      async () => {
        const { store, storedRecords } = await open();
        const sessA = { ...tenants.a, agentId: "agent-a", sessionId: "session-a" };
        const view = createTenantScopedMemoryStore(store, sessA, multiOptions);
        const t1 = await view.put(turn(sessA, "t1", 0, CONTENT, [TAG]) as never);
        const fct = await view.put(
          fact(sessA, [t1.id], "F2_fact_object_erased", "shared") as never,
        );
        const receipt = await erase(entry, store, t1.id);
        expect(
          (await storedRecords()).some((record) => record.id === fct.id),
          "the same-org derived fact of the erased turn is still live",
        ).toBe(false);
        if (receipt !== undefined)
          expect(receipt, "the receipt did not verify").toMatchObject({ verified: true });
      },
    );
  });
}

const source = (turnId: string, turnIndex: number, sessionId: string) => ({
  version: "omega-conversation-raw/v1",
  conversationId: "conv-1",
  sessionId,
  turnIndex,
  turnId,
  speaker: "ana",
  role: "user",
  coordinateSystem: "stored-record",
  originalSpan: { start: 0, end: 30 },
  participants: [{ id: "ana", name: "Ana" }],
});

function turn(
  binding: { readonly sessionId: string },
  turnId: string,
  turnIndex: number,
  content: string,
  tags: readonly string[] = [],
) {
  return {
    ...binding,
    scope: "session" as const,
    kind: "episodic" as const,
    content,
    tags: ["conversation", ...tags],
    importance: 0.3,
    metadata: { source: source(turnId, turnIndex, binding.sessionId) },
  };
}

/** A conversation fact shaped like extract/conversation-facts.ts and ingest/pipeline.ts write it. */
function fact(
  binding: { readonly sessionId: string },
  sourceRecordIds: readonly string[],
  object: string,
  relation: string,
) {
  const canonicalKey = JSON.stringify(["omega-conversation-fact/v1", "ana", relation, object]);
  return {
    ...binding,
    scope: "session" as const,
    kind: "semantic" as const,
    content: `Ana ${relation} a contact detail`,
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    metadata: {
      source: source("t1", 0, binding.sessionId),
      fact: {
        version: "omega-conversation-fact/v1",
        canonicalKey,
        subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
        subject: "Ana",
        relation,
        object,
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
  };
}
