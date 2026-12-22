import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
  type MemoryOperation,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.2 (RED) on SQLite, item d-carry-1: a tenant view over a DEFAULT single-org store (tenancy omitted or "single-org", no orgId anywhere).
// Evidence class: deterministic fixtures through public entry points (no model, no network); every API used here exists at REL (1cc1eca8),
// at v3 (be1c7dd6) and at the v3.1 head (77c016e0).
//
// Ruling A (fi-security, v3.2): an entry in the caller's own scope by ids (org unknown or equal) that names the erased id or holds its text, or a
// live derived conversation fact that names it, and that the erase did not scrub, makes the receipt verified:false. Counting does not write. The view
// is multi-tenant on the write side, so the erase through the view writes none of those: the receipt must read verified:false and the peer's
// entries and the fact must stay byte-identical. The administrator's erase of the same store still scrubs them and verifies (positive controls).
// E1 is verifiablyDeleteMemory(view, id); E2 is view.delete(id, { redactContent }) then view.redactMemoryOperations(id, { includeLinks }) (no receipt,
// so only the no-write half is asserted). SQLite has no record update: the peer keeps the quote in its live body, and the check reads its op-log entries.
// The CLI default-path variant is not covered here.

const CONTENT = "Ana V32_DCARRY1_CANARY_1 private note";
const binding = { ownerId: "owner-a", agentId: "agent-a", sessionId: "session-a" };
const otherBinding = { ownerId: "owner-a", agentId: "agent-a", sessionId: "session-other" };
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Tenancy = { tenancy?: "single-org" };
const tenancies: readonly [string, Tenancy][] = [
  ["tenancy omitted", {}],
  ['tenancy "single-org"', { tenancy: "single-org" }],
];
const T = { timeout: 60_000 };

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

async function open(tenancy: Tenancy): Promise<SqliteMemoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v32-sqlite-"));
  dirs.push(dir);
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"), tenancy);
  stores.push(store);
  return store;
}

function administrator(store: SqliteMemoryStore): MemoryStore {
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

const source = (turnId: string, sessionId: string) => ({
  version: "omega-conversation-raw/v1",
  conversationId: "conv-1",
  sessionId,
  turnIndex: 0,
  turnId,
  speaker: "ana",
  role: "user",
  coordinateSystem: "stored-record",
  originalSpan: { start: 0, end: 30 },
  participants: [{ id: "ana", name: "Ana" }],
});
const turn = {
  ...binding,
  scope: "session" as const,
  kind: "episodic" as const,
  content: CONTENT,
  tags: ["conversation"],
  importance: 0.3,
  metadata: { source: source("t1", binding.sessionId) },
};
const factOf = (
  b: { ownerId: string; agentId: string; sessionId: string },
  turnId: string,
  object: string,
) => ({
  ...b,
  scope: "session" as const,
  kind: "semantic" as const,
  content: "Ana shared a contact detail",
  tags: ["conversation", "conversation-fact"],
  importance: 0.5,
  metadata: {
    source: source("t1", b.sessionId),
    fact: {
      version: "omega-conversation-fact/v1",
      canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", object]),
      subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
      subject: "Ana",
      relation: "shared",
      object,
      assertionStatus: "asserted",
      negated: false,
      event: false,
      sourceRecordIds: [turnId],
      sourceTurnIds: ["t1"],
      sourceSpans: [{ recordId: turnId, turnId: "t1", start: 0, end: 10, quote: "Ana shared" }],
      participants: [{ id: "ana", name: "Ana" }],
    },
  },
});
/** A same-scope peer's metadata that names the erased id (edge) and holds its text (quote with a payload). */
const peerMetadata = (id: string) => ({
  edge: { sourceId: id, kind: "supports" },
  quote: { memoryId: id, field: "content", text: CONTENT },
});

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const liveOf = async (store: SqliteMemoryStore, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );

/** The erased turn, a live same-scope org-less peer whose op-log entry names the id and holds the text, and optionally a live org-less fact of the turn. */
async function seed(
  store: SqliteMemoryStore,
  options: { peer?: boolean; withFact?: boolean; otherSessionFact?: boolean } = {},
) {
  const view = createTenantScopedMemoryStore(store as unknown as MemoryStore, binding);
  const ana = await view.put(turn);
  const peer =
    options.peer === false
      ? undefined
      : await view.put({
          ...binding,
          scope: "session",
          content: "Bo quotes Ana",
          tags: [],
          importance: 0.5,
          metadata: peerMetadata(ana.id),
        });
  const fact = options.withFact ? await view.put(factOf(binding, ana.id, "V32_obj")) : undefined;
  const other = options.otherSessionFact
    ? await createTenantScopedMemoryStore(store as unknown as MemoryStore, otherBinding).put(
        factOf(otherBinding, ana.id, "V32_other"),
      )
    : undefined;
  for (const record of [ana, peer, fact, other])
    if (record !== undefined)
      expect(JSON.stringify(record), "fixture: the record names no orgId").not.toContain("orgId");
  if (peer !== undefined) {
    expect(
      entriesOf(await store.listOperations(), peer.id),
      "fixture: the peer's entry names the erased id",
    ).toContain(ana.id);
    expect(
      entriesOf(await store.listOperations(), peer.id),
      "fixture: the peer's entry holds the erased text",
    ).toContain(CONTENT);
    expect(await liveOf(store, peer.id), "fixture: the peer is live").toContain(peer.id);
  }
  if (fact !== undefined)
    expect(await liveOf(store, fact.id), "fixture: the fact is live").toContain(fact.id);
  return { view, ana, peer, fact, other };
}

async function viewErase(
  entry: "E1" | "E2",
  view: MemoryStore,
  id: string,
): Promise<MemoryDeletionReceipt | undefined> {
  if (entry === "E1") return verifiablyDeleteMemory(view, id, { verifyAttempts: 1 });
  expect(await view.delete(id, { redactContent: true }), "fixture: the view's delete").toBe(true);
  await (view as unknown as SqliteMemoryStore).redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

describe("SqliteMemoryStore: a tenant view over a default single-org store (v3.2, d-carry-1)", () => {
  for (const [label, tenancy] of tenancies) {
    // BEHAVIOUR REDs: verified:false and no write.
    it(
      `[d-carry-1] sqlite, ${label}, view E1: an org-less same-scope peer's entry that names the id and holds the text is counted (verified:false) and not written`,
      T,
      async () => {
        const store = await open(tenancy);
        const { view, ana, peer } = await seed(store);
        const before = await store.listOperations();
        const receipt = await viewErase("E1", view, ana.id);
        expect
          .soft(
            entriesOf(await store.listOperations(), peer!.id) === entriesOf(before, peer!.id),
            "the view erase wrote the peer's entry",
          )
          .toBe(true);
        expect
          .soft(
            receipt,
            "d-carry-1: the receipt reads verified:true while the peer's entry keeps the erased id and text",
          )
          .toMatchObject({ found: true, verified: false });
        expect
          .soft(JSON.stringify(receipt), "the receipt names no id of the peer")
          .not.toContain(peer!.id);
        expect.soft(JSON.stringify(receipt), "the receipt is value-free").not.toContain(CONTENT);
      },
    );

    it(
      `[d-carry-1] sqlite, ${label}, view E1: a live org-less same-scope derived fact naming the id is counted (verified:false) and left as it was`,
      T,
      async () => {
        const store = await open(tenancy);
        const { view, ana, fact } = await seed(store, { peer: false, withFact: true });
        const before = await liveOf(store, fact!.id);
        const receipt = await viewErase("E1", view, ana.id);
        expect
          .soft(
            (await liveOf(store, fact!.id)) === before,
            "the view erase wrote or erased the fact",
          )
          .toBe(true);
        expect
          .soft(
            receipt,
            "d-carry-1: the receipt reads verified:true over a live derived fact that names the erased id",
          )
          .toMatchObject({ found: true, verified: false });
        expect
          .soft(JSON.stringify(receipt), "the receipt names no id of the fact")
          .not.toContain(fact!.id);
      },
    );

    it(
      `[d-carry-1] sqlite, ${label}, view E1: the peer's entry and the live fact together give verified:false, neither is written`,
      T,
      async () => {
        const store = await open(tenancy);
        const { view, ana, peer, fact } = await seed(store, { withFact: true });
        const beforeLog = await store.listOperations(),
          beforeFact = await liveOf(store, fact!.id);
        const receipt = await viewErase("E1", view, ana.id);
        expect
          .soft(
            entriesOf(await store.listOperations(), peer!.id) === entriesOf(beforeLog, peer!.id),
            "the view erase wrote the peer's entry",
          )
          .toBe(true);
        expect
          .soft(
            (await liveOf(store, fact!.id)) === beforeFact,
            "the view erase wrote or erased the fact",
          )
          .toBe(true);
        expect
          .soft(
            receipt,
            "d-carry-1: the receipt reads verified:true over the peer's entry and a live fact",
          )
          .toMatchObject({ found: true, verified: false });
      },
    );

    // NO-WRITE control (passes at the start head and at the fixed head).
    it(
      `[no-write control] sqlite, ${label}, view E2 delete+redactMemoryOperations: the peer's entry and the fact are left byte-identical`,
      T,
      async () => {
        const store = await open(tenancy);
        const { view, ana, peer, fact } = await seed(store, { withFact: true });
        const beforeLog = await store.listOperations(),
          beforeFact = await liveOf(store, fact!.id);
        await viewErase("E2", view, ana.id);
        expect(
          entriesOf(await store.listOperations(), peer!.id) === entriesOf(beforeLog, peer!.id),
          "the view erase wrote the peer's entry",
        ).toBe(true);
        expect(
          (await liveOf(store, fact!.id)) === beforeFact,
          "the view erase wrote or erased the fact",
        ).toBe(true);
      },
    );

    // POSITIVE CONTROLS (pass at the start head and at the fixed head).
    it(
      `[positive control] sqlite, ${label}, view E1: a clean erase (no peer, no fact) reads verified:true`,
      T,
      async () => {
        const store = await open(tenancy);
        const { view, ana } = await seed(store, { peer: false });
        const receipt = await viewErase("E1", view, ana.id);
        expect(receipt, "a clean view erase did not verify").toMatchObject({
          found: true,
          verified: true,
        });
        expect(await liveOf(store, ana.id), "the erased record is still live").toBe("[]");
      },
    );

    it(
      `[positive control] sqlite, ${label}, view E1: a fact of another session (another scope) that names the id is neither counted nor erased`,
      T,
      async () => {
        const store = await open(tenancy);
        const { view, ana, other } = await seed(store, { peer: false, otherSessionFact: true });
        const before = await liveOf(store, other!.id);
        const receipt = await viewErase("E1", view, ana.id);
        expect(
          (await liveOf(store, other!.id)) === before,
          "the erase reached another scope's fact",
        ).toBe(true);
        expect(
          receipt,
          "a reference of another scope was counted against the receipt",
        ).toMatchObject({ found: true, verified: true });
      },
    );

    it(
      `[positive control] sqlite, ${label}, administrator E1 (no view): the org-less peer's entry is scrubbed, the org-less fact is erased, the receipt verifies`,
      T,
      async () => {
        const store = await open(tenancy);
        const { ana, peer, fact } = await seed(store, { withFact: true });
        const receipt = await verifiablyDeleteMemory(administrator(store), ana.id, {
          verifyAttempts: 1,
        });
        const log = await store.listOperations();
        expect(
          entriesOf(log, peer!.id).includes(CONTENT),
          "the administrator erase left the erased text in the peer's entry",
        ).toBe(false);
        expect(
          entriesOf(log, peer!.id).includes(`"sourceId":"${ana.id}"`),
          "the administrator erase left the erased id as a source in the peer's entry",
        ).toBe(false);
        expect(
          await liveOf(store, fact!.id),
          "the administrator erase left the org-less derived fact",
        ).toBe("[]");
        expect(receipt, "the administrator erase did not verify").toMatchObject({
          found: true,
          verified: true,
        });
      },
    );
  }
});
