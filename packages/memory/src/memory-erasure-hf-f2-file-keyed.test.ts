import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  type MemoryConnector,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3 F2 RED (FileMemoryStore, default keyed/sealed encryption, multi-tenant). Evidence class: deterministic fixtures through public entry points only.
//
// Rule under test: an administrator's erase of org-a's record must act only on what is KNOWN to be org-a's. A logged operation snapshot carries no orgId, so an
// entry whose record is not live (a plain-deleted record, or one only a fresh handle still sees through its entry) has an UNKNOWN org, and an unknown org is not a match:
// the erase must leave it byte-identical and must not count it as residual. The same holds when the org is unknown on either side (an org-less record).
//
// Two administrator entry points, both required for every case:
//   E1 = verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 })   (returns the receipt)
//   E2 = store.delete(id, { redactContent: true, allTenants: true, actor }) then store.redactMemoryOperations(id, { includeLinks: true })   (no receipt)
//
// "Byte-identical" = JSON.stringify of the other record's op-log entries, read back from the STORED log through a FRESH FileMemoryStore handle on the same
// file, and (for a live record) of the record itself, before and after the erase.
//
// Ownership note for the fixtures: org-a and org-b REUSE the same ownerId, agentId and sessionId (a real shape: user and agent ids are chosen by the writer and
// repeat across orgs). Only the orgId tells them apart, and a logged snapshot does not carry it. (With different owner ids a snapshot already places the entry in
// another owner's scope and the entry is untouched even before the fix, so that fixture would not exercise the defect.)
// Messages are value-free: no record text is printed; booleans are asserted so a failure does not echo a log.

const CONTENT = "Ana F2_ERASURE_CANARY_1 private note";
const TAG = "F2_ERASURE_CANARY_2";
const LABEL = "F2_ERASURE_CANARY_LINK";
const OBJECT_CANARY = "F2_CANARY_fact_object_ana_private_8841";

const owner = "owner-shared",
  agent = "agent-a",
  session = "session-a";
const orgA = { orgId: "org-a", ownerId: owner };
const orgB = { orgId: "org-b", ownerId: owner };
const options = { tenancy: "multi-tenant" as const }; // default (keyed/sealed) file encryption: no `encryption` option

/** The id-only reference shapes of P1-1. */
const shapes = {
  sourceId: (id: string) => ({ edge: { sourceId: id, kind: "supports" } }),
  targetId: (id: string) => ({ edge: { targetId: id, kind: "supports" } }),
  memoryIdField: (id: string) => ({ cite: { memoryId: id, field: "summary" } }),
} as const;
type Shape = keyof typeof shapes;
const shapeNames = Object.keys(shapes) as Shape[];

type Entry = "verifiablyDeleteMemory" | "delete+redactMemoryOperations";
const entries: readonly Entry[] = ["verifiablyDeleteMemory", "delete+redactMemoryOperations"];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(fileOptions?: { tenancy: "multi-tenant" }) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69hf-f2-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const fresh = () => new FileMemoryStore(file, fileOptions); // a fresh handle on the same file, same options
  const store = fresh();
  /** The operation log as stored, read back through a fresh handle. */
  const storedLog = async (): Promise<MemoryOperation[]> => fresh().listOperations();
  /** The live records as stored, read back through a fresh handle. */
  const storedLive = async (id: string): Promise<string> =>
    JSON.stringify(
      (await fresh().list(undefined, { allTenants: true })).filter((record) => record.id === id),
    );
  return { file, store, fresh, storedLog, storedLive };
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

const actor = { userId: "fixture-administrator" };
async function erase(
  entry: Entry,
  store: MemoryConnector,
  id: string,
  expectDeleted = true,
): Promise<MemoryDeletionReceipt | undefined> {
  if (entry === "verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
  const deleted = await store.delete(id, { redactContent: true, allTenants: true, actor });
  if (expectDeleted)
    expect(deleted, "fixture: the erased record was live and the E2 delete removed it").toBe(true);
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const names = (text: string, id: string): boolean => text.includes(id);
const isLive = async (store: MemoryConnector, id: string): Promise<boolean> =>
  (await store.list(undefined, { allTenants: true })).some((record) => record.id === id);

/** What a failing case must show: the other record's entries and live record are byte-identical, and the erase of Ana's own text still happened. */
async function expectUntouched(args: {
  storedLog: () => Promise<MemoryOperation[]>;
  storedLive?: (id: string) => Promise<string>;
  other: string;
  before: string;
  liveBefore?: string;
  ana: string;
  what: string;
}) {
  const log = await args.storedLog();
  expect
    .soft(
      entriesOf(log, args.other) === args.before,
      `an erase of the org-a (or org-less) record wrote the op entry of ${args.what}`,
    )
    .toBe(true);
  if (args.storedLive !== undefined)
    expect
      .soft(
        (await args.storedLive(args.other)) === args.liveBefore,
        `an erase of the org-a (or org-less) record changed ${args.what} (live record)`,
      )
      .toBe(true);
  const text = JSON.stringify(log);
  for (const held of [CONTENT, TAG])
    expect(text.includes(held), "Ana's own entries still hold her text after the erase").toBe(
      false,
    );
}

describe("file store (keyed, multi-tenant): an administrator's erase acts only on what is known to be the erased record's org (v3 F2)", () => {
  // ---- (1) NON-LIVE other-org records: only a snapshot without orgId is left ----
  const placements = {
    "agent scope": {
      scope: "agent" as const,
      a: { ...orgA, agentId: agent },
      b: { ...orgB, agentId: agent },
    },
    "org scope": { scope: "org" as const, a: orgA, b: orgB },
  };
  for (const entry of entries)
    for (const [where, place] of Object.entries(placements))
      for (const shape of shapeNames) {
        it(`(1) ${entry}: org-b's plain-deleted ${where} record that names the erased id by ${shape} stays byte-identical`, async () => {
          const { store, storedLog } = await open(options);
          const viewA = createTenantScopedMemoryStore(store, place.a, options),
            viewB = createTenantScopedMemoryStore(store, place.b, options);
          const ana = await viewA.put({
            ...place.a,
            scope: place.scope,
            content: CONTENT,
            tags: [TAG],
            importance: 0.5,
          });
          const bo = await viewB.put({
            ...place.b,
            scope: place.scope,
            content: "Bo keeps a plain note",
            tags: [],
            importance: 0.5,
            metadata: shapes[shape](ana.id),
          });
          expect(
            await viewB.delete(bo.id),
            "fixture: org-b's plain delete (no redactContent) removed its record",
          ).toBe(true);
          expect(await isLive(store, bo.id), "fixture: org-b's record is not live").toBe(false);
          const before = entriesOf(await storedLog(), bo.id);
          expect(
            names(before, ana.id),
            "fixture: org-b's logged snapshot names the erased id",
          ).toBe(true);
          expect(
            before.includes("Bo keeps a plain note"),
            "fixture: org-b's snapshot is plain (not redacted)",
          ).toBe(true);

          const receipt = await erase(entry, store, ana.id);
          await expectUntouched({
            storedLog,
            other: bo.id,
            before,
            ana: ana.id,
            what: `org-b's plain-deleted ${where} record`,
          });
          if (receipt !== undefined)
            expect
              .soft(
                receipt,
                "org-b's snapshot has an unknown org and the same ids: it is counted and the erase is unverified (v3.2 ruling A)",
              )
              .toMatchObject({ verified: false, auditContentResidual: true });
        });
      }

  // ---- (2) FRESH HANDLE / crash: Ana deleted with redactContent but not yet redacted, the erase runs again on a fresh handle ----
  for (const entry of entries)
    for (const shape of shapeNames) {
      it(`(2) ${entry}: after a crash between delete and redaction, the re-run on a fresh handle leaves org-b's live record naming the id by ${shape} byte-identical`, async () => {
        const { store, fresh, storedLog, storedLive } = await open(options);
        const viewA = createTenantScopedMemoryStore(
            store,
            { ...orgA, agentId: agent, sessionId: session },
            options,
          ),
          viewB = createTenantScopedMemoryStore(
            store,
            { ...orgB, agentId: agent, sessionId: session },
            options,
          );
        const ana = await viewA.put({
          ...orgA,
          agentId: agent,
          sessionId: session,
          scope: "session",
          content: CONTENT,
          tags: [TAG],
          importance: 0.5,
        });
        const bo = await viewB.put({
          ...orgB,
          agentId: agent,
          sessionId: session,
          scope: "session",
          content: "Bo keeps a plain note",
          tags: [],
          importance: 0.5,
          metadata: shapes[shape](ana.id),
        });
        // The crash: Ana is deleted with redactContent, and redactMemoryOperations does not run.
        expect(
          await store.delete(ana.id, { redactContent: true, allTenants: true, actor }),
          "fixture: Ana's delete removed her record",
        ).toBe(true);
        const handle = fresh(); // the re-run happens on a fresh handle (the process restarted)
        expect(
          await isLive(handle, ana.id),
          "fixture: on the fresh handle Ana's record is not live",
        ).toBe(false);
        expect(
          await isLive(handle, bo.id),
          "fixture: on the fresh handle org-b's record is live",
        ).toBe(true);
        const before = entriesOf(await storedLog(), bo.id),
          liveBefore = await storedLive(bo.id);
        expect(
          names(before, ana.id) && names(liveBefore, ana.id),
          "fixture: org-b's entry and live record name the erased id",
        ).toBe(true);

        await erase(entry, handle, ana.id, false);
        await expectUntouched({
          storedLog,
          storedLive,
          other: bo.id,
          before,
          liveBefore,
          ana: ana.id,
          what: "org-b's live record",
        });
      });
    }

  // ---- (3) LIVE other-org record with reused ids that names the erased id by id only ----
  for (const entry of entries)
    for (const shape of shapeNames) {
      it(`(3) ${entry}: org-b's live record with reused agent and session ids naming the erased id by ${shape} is neither written nor counted`, async () => {
        const { store, storedLog, storedLive } = await open(options);
        const viewA = createTenantScopedMemoryStore(
            store,
            { ...orgA, agentId: agent, sessionId: session },
            options,
          ),
          viewB = createTenantScopedMemoryStore(
            store,
            { ...orgB, agentId: agent, sessionId: session },
            options,
          );
        const ana = await viewA.put({
          ...orgA,
          agentId: agent,
          sessionId: session,
          scope: "session",
          content: CONTENT,
          tags: [TAG],
          importance: 0.5,
        });
        const bo = await viewB.put({
          ...orgB,
          agentId: agent,
          sessionId: session,
          scope: "session",
          content: "Bo keeps a plain note",
          tags: [],
          importance: 0.5,
          metadata: shapes[shape](ana.id),
        });
        const before = entriesOf(await storedLog(), bo.id),
          liveBefore = await storedLive(bo.id);
        expect(
          names(before, ana.id) && names(liveBefore, ana.id),
          "fixture: org-b's entry and live record name the erased id",
        ).toBe(true);
        expect(await isLive(store, bo.id), "fixture: org-b's record is live").toBe(true);

        const receipt = await erase(entry, store, ana.id);
        await expectUntouched({
          storedLog,
          storedLive,
          other: bo.id,
          before,
          liveBefore,
          ana: ana.id,
          what: "org-b's live record",
        });
        if (receipt !== undefined)
          expect
            .soft(
              receipt,
              "org-b's id-only reference (an unknown org on one side) was counted as residual",
            )
            .toMatchObject({ verified: true, auditContentResidual: false });
      });
    }

  // ---- (4) org-less conversation fact naming an org-less turn ----
  // The most faithful org-less construction the public API allows: a FileMemoryStore opened with NO tenancy option (default single-org, default keyed encryption) accepts
  // records that name no orgId, and stores their snapshots and live records without one. The turn and the fact are both put through that store, then the store is reopened as
  // a fresh handle (the erase runs on it). Both have an unknown org, so the fact is not "org-a's derived fact": it is not written, so it stays live and byte-identical, and the verify counts it.
  // At the release (no fact erase exists there) the redaction scrubs only the id-only reference shapes (sourceId, targetId, memoryId+field), not metadata.fact.sourceRecordIds, so the fact
  // also carries `metadata.edge.sourceId = <turn id>`: that is what the release writes in the fact's own op-log entry and live record, and what the case checks stays byte-identical.
  const binding = { ownerId: owner, agentId: agent, sessionId: session };
  const source = (turnId: string) => ({
    version: "omega-conversation-raw/v1",
    conversationId: "conv-1",
    sessionId: session,
    turnIndex: 0,
    turnId,
    speaker: "ana",
    role: "user",
    coordinateSystem: "stored-record",
    originalSpan: { start: 0, end: 30 },
    participants: [{ id: "ana", name: "Ana" }],
  });
  const turn = () => ({
    ...binding,
    scope: "session" as const,
    kind: "episodic" as const,
    content: CONTENT,
    tags: [TAG],
    importance: 0.3,
    metadata: { source: source("t1") },
  });
  const fact = (sourceRecordIds: readonly string[], extra: Record<string, unknown> = {}) => ({
    ...binding,
    scope: "session" as const,
    kind: "semantic" as const,
    content: "Ana shared a contact detail",
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    metadata: {
      source: source("t1"),
      ...extra,
      fact: {
        version: "omega-conversation-fact/v1",
        canonicalKey: JSON.stringify([
          "omega-conversation-fact/v1",
          "ana",
          "shared",
          OBJECT_CANARY,
        ]),
        subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
        subject: "Ana",
        relation: "shared",
        object: OBJECT_CANARY,
        assertionStatus: "asserted",
        negated: false,
        event: false,
        sourceRecordIds: [...sourceRecordIds],
        sourceTurnIds: ["t1"],
        sourceSpans: sourceRecordIds.map((recordId) => ({
          recordId,
          turnId: "t1",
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
      const { file, store, fresh, storedLog, storedLive } = await open(undefined);
      const t1 = await store.put(turn() as never),
        derived = await store.put(fact([t1.id], shapes.sourceId(t1.id)) as never);
      expect(
        [t1, derived].some((record) => (record as { orgId?: unknown }).orgId !== undefined),
        "fixture: both records name no orgId",
      ).toBe(false);
      const handle = new FileMemoryStore(file, options); // a fresh handle: the erase runs on the store reopened MULTI-TENANT (v3.1: a single-org store matches org-less records)
      const before = entriesOf(await storedLog(), derived.id),
        liveBefore = await storedLive(derived.id);
      expect(
        names(before, t1.id) && names(liveBefore, t1.id),
        "fixture: the fact's entry and live record name the erased turn",
      ).toBe(true);
      expect(await isLive(handle, derived.id), "fixture: the fact is live").toBe(true);

      const receipt = await erase(entry, handle, t1.id);
      expect
        .soft(
          await isLive(fresh(), derived.id),
          "the erase of the turn removed an org-less fact (unknown org is not a match)",
        )
        .toBe(true);
      await expectUntouched({
        storedLog,
        storedLive,
        other: derived.id,
        before,
        liveBefore,
        ana: t1.id,
        what: "the org-less fact",
      });
      if (receipt !== undefined)
        expect
          .soft(receipt, "an org-less fact in the erased turn's scope by ids was not counted")
          .toMatchObject({ verified: false });
    });
  }

  // ---- positive controls: legitimate same-org erase and clean erase (must pass at the release and at HEAD) ----
  for (const entry of entries) {
    it(`positive control ${entry}: a record of the erased record's own org and scope that names it by sourceId is scrubbed, and Ana's text goes`, async () => {
      const { store, storedLog } = await open(options);
      const viewA = createTenantScopedMemoryStore(store, orgA, options);
      const ana = await viewA.put({
        ...orgA,
        scope: "user",
        content: CONTENT,
        tags: [TAG],
        importance: 0.5,
      });
      const peer = await viewA.put({
        ...orgA,
        scope: "user",
        content: "Ana's other note",
        tags: [],
        importance: 0.5,
      });
      const own = await viewA.put({
        ...orgA,
        scope: "user",
        content: "Ana's third note",
        tags: [],
        importance: 0.5,
        metadata: shapes.sourceId(ana.id),
      });
      await store.createLink({
        sourceId: ana.id,
        targetId: peer.id,
        kind: "supports",
        label: LABEL,
      });
      expect(
        names(entriesOf(await storedLog(), own.id), ana.id),
        "fixture: the same-org record's entry names the erased id",
      ).toBe(true);

      const receipt = await erase(entry, store, ana.id);
      const log = await storedLog();
      expect(
        names(entriesOf(log, own.id), ana.id),
        "the erase left the erased id in the same-org record's entry",
      ).toBe(false);
      for (const held of [CONTENT, TAG, LABEL])
        expect(
          JSON.stringify(log).includes(held),
          "the erase left the erased record's or its link's text in the log",
        ).toBe(false);
      // The receipt is not asserted verified here: the same-org record is LIVE and its own metadata still names the erased id, which the document check counts as a
      // residual by design (the erase does not rewrite live records). A clean erase with nothing referencing it (next control) is the verified:true control.
      if (receipt !== undefined)
        expect(receipt, "the same-org erase did not delete the record").toMatchObject({
          deleted: true,
        });
    });

    it(`positive control ${entry}: a clean erase with nothing referencing it verifies`, async () => {
      const { store, storedLog } = await open(options);
      const viewA = createTenantScopedMemoryStore(store, orgA, options);
      const ana = await viewA.put({
        ...orgA,
        scope: "user",
        content: CONTENT,
        tags: [TAG],
        importance: 0.5,
      });
      await viewA.put({
        ...orgA,
        scope: "user",
        content: "Ana's other note",
        tags: [],
        importance: 0.5,
      });

      const receipt = await erase(entry, store, ana.id);
      const log = JSON.stringify(await storedLog());
      for (const held of [CONTENT, TAG])
        expect(log.includes(held), "the erase left the erased record's text in the log").toBe(
          false,
        );
      if (receipt !== undefined)
        expect(receipt, "a clean erase did not verify").toMatchObject({
          verified: true,
          auditContentResidual: false,
        });
    });
  }

  // P1-10 exists at HEAD only (the release has no derived-fact erase), so this control fails at the release. It is an E1 case: E2 (store.delete + redactMemoryOperations) does not erase facts.
  it("positive control P1-10: an org-a derived fact of the erased turn in the same org and scope is erased (verifiablyDeleteMemory)", async () => {
    const { store } = await open(options);
    const ids = { ...orgA, agentId: agent, sessionId: session };
    const viewA = createTenantScopedMemoryStore(store, ids, options);
    const t1 = await viewA.put({ ...turn(), ...ids } as never),
      derived = await viewA.put({ ...fact([t1.id]), ...ids } as never);
    expect(
      await isLive(store, derived.id),
      "fixture: the same-org fact is live before the erase",
    ).toBe(true);
    const receipt = await verifiablyDeleteMemory(administrator(store), t1.id, {
      verifyAttempts: 1,
    });
    expect(
      await isLive(store, derived.id),
      "the same-org derived fact survived the erase of its turn",
    ).toBe(false);
    expect(receipt, "the same-org erase did not verify").toMatchObject({ verified: true });
  });
});
