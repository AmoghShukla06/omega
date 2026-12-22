import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.2 (RED), item d-carry-1: a tenant view over a DEFAULT single-org store (tenancy omitted or "single-org", no orgId anywhere).
// Evidence class: deterministic fixtures through public entry points only (no model, no network); every API used here exists at REL
// (1cc1eca8), at v3 (be1c7dd6) and at the v3.1 head (77c016e0), so the same file runs at all of them.
//
// Ruling A (fi-security, v3.2): an entry in the caller's own scope by ids (org unknown or equal) that names the erased id or holds its text,
// or a live derived conversation fact that names it, and that the erase did not scrub, makes the receipt verified:false. Counting does not
// write. The view is multi-tenant on the write side, so the erase through the view writes none of those: the receipt must read
// verified:false and the peer's entries and the fact must stay byte-identical. The administrator's erase of the same store still scrubs
// them and verifies (positive controls). Entry points: E1 verifiablyDeleteMemory(view, id); E2 view.delete(id, { redactContent }) followed
// by view.redactMemoryOperations(id, { includeLinks }) (E2 returns no receipt, so only the no-write half is asserted there).
// The CLI default-path variant is not covered here.

const CONTENT = "Ana V32_DCARRY1_CANARY_1 private note";
const binding = { ownerId: "owner-a", agentId: "agent-a", sessionId: "session-a" };
const otherBinding = { ownerId: "owner-a", agentId: "agent-a", sessionId: "session-other" };
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Store = InMemoryMemoryStore | FileMemoryStore;
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Tenancy = { tenancy?: "single-org" };
const tenancies: readonly [string, Tenancy][] = [
  ["tenancy omitted", {}],
  ['tenancy "single-org"', { tenancy: "single-org" }],
];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(kind: Kind, tenancy: Tenancy): Promise<Store> {
  if (kind === "inmemory") return new InMemoryMemoryStore(tenancy);
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return new FileMemoryStore(
    file,
    kind === "file-plain" ? { ...tenancy, encryption: false as const } : { ...tenancy },
  );
}

function administrator(store: Store): MemoryStore {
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
const liveOf = async (store: Store, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );

/**
 * The erased turn, a live same-scope org-less peer whose op-log entry names the id and holds the text (the peer's live body is updated to a
 * clean metadata, so the id and text sit in its entries only), and, with `withFact`, a live same-scope org-less conversation fact of the turn.
 */
async function seed(
  store: Store,
  options: { peer?: boolean; withFact?: boolean; otherSessionFact?: boolean } = {},
) {
  const view = createTenantScopedMemoryStore(store, binding);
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
  if (peer !== undefined) await store.update(peer.id, { metadata: { plain: true } }, { ...admin });
  const fact = options.withFact ? await view.put(factOf(binding, ana.id, "V32_obj")) : undefined;
  const other = options.otherSessionFact
    ? await createTenantScopedMemoryStore(store, otherBinding).put(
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

/** The view erase of `id`: E1 returns the receipt; E2 returns none. */
async function viewErase(
  entry: "E1" | "E2",
  store: Store,
  view: MemoryStore,
  id: string,
): Promise<MemoryDeletionReceipt | undefined> {
  void store;
  if (entry === "E1") return verifiablyDeleteMemory(view, id, { verifyAttempts: 1 });
  expect(await view.delete(id, { redactContent: true }), "fixture: the view's delete").toBe(true);
  await (view as unknown as Store).redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

describe.each(kinds)(
  "%s store: a tenant view over a default single-org store (v3.2, d-carry-1)",
  (kind) => {
    for (const [label, tenancy] of tenancies) {
      // BEHAVIOUR REDs: verified:false and no write.
      it(`[d-carry-1] ${kind}, ${label}, view E1: an org-less same-scope peer's entry that names the id and holds the text is counted (verified:false) and not written`, async () => {
        const store = await open(kind, tenancy);
        const { view, ana, peer } = await seed(store);
        const before = await store.listOperations();
        const receipt = await viewErase("E1", store, view, ana.id);
        const after = await store.listOperations();
        expect
          .soft(
            entriesOf(after, peer!.id) === entriesOf(before, peer!.id),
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
      });

      it(`[d-carry-1] ${kind}, ${label}, view E1: a live org-less same-scope derived fact naming the id is counted (verified:false) and left as it was`, async () => {
        const store = await open(kind, tenancy);
        const { view, ana, fact } = await seed(store, { peer: false, withFact: true });
        const before = await liveOf(store, fact!.id);
        const receipt = await viewErase("E1", store, view, ana.id);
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
      });

      it(`[d-carry-1] ${kind}, ${label}, view E1: the peer's entry and the live fact together give verified:false, neither is written`, async () => {
        const store = await open(kind, tenancy);
        const { view, ana, peer, fact } = await seed(store, { withFact: true });
        const beforeLog = await store.listOperations(),
          beforeFact = await liveOf(store, fact!.id);
        const receipt = await viewErase("E1", store, view, ana.id);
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
      });

      // NO-WRITE controls (pass at the start head and at the fixed head): E2 through the view writes neither the peer's entry nor the fact.
      it(`[no-write control] ${kind}, ${label}, view E2 delete+redactMemoryOperations: the peer's entry and the fact are left byte-identical`, async () => {
        const store = await open(kind, tenancy);
        const { view, ana, peer, fact } = await seed(store, { withFact: true });
        const beforeLog = await store.listOperations(),
          beforeFact = await liveOf(store, fact!.id);
        await viewErase("E2", store, view, ana.id);
        expect(
          entriesOf(await store.listOperations(), peer!.id) === entriesOf(beforeLog, peer!.id),
          "the view erase wrote the peer's entry",
        ).toBe(true);
        expect(
          (await liveOf(store, fact!.id)) === beforeFact,
          "the view erase wrote or erased the fact",
        ).toBe(true);
      });

      // POSITIVE CONTROLS (pass at the start head and at the fixed head).
      it(`[positive control] ${kind}, ${label}, view E1: a clean erase (no peer, no fact) reads verified:true`, async () => {
        const store = await open(kind, tenancy);
        const { view, ana } = await seed(store, { peer: false });
        const receipt = await viewErase("E1", store, view, ana.id);
        expect(receipt, "a clean view erase did not verify").toMatchObject({
          found: true,
          verified: true,
        });
        expect(await liveOf(store, ana.id), "the erased record is still live").toBe("[]");
      });

      it(`[positive control] ${kind}, ${label}, view E1: a fact of another session (another scope) that names the id is neither counted nor erased`, async () => {
        const store = await open(kind, tenancy);
        const { view, ana, other } = await seed(store, { peer: false, otherSessionFact: true });
        const before = await liveOf(store, other!.id);
        const receipt = await viewErase("E1", store, view, ana.id);
        expect(
          (await liveOf(store, other!.id)) === before,
          "the erase reached another scope's fact",
        ).toBe(true);
        expect(
          receipt,
          "a reference of another scope was counted against the receipt",
        ).toMatchObject({ found: true, verified: true });
      });

      it(`[positive control] ${kind}, ${label}, administrator E1 (no view): the org-less peer's entry is scrubbed, the org-less fact is erased, the receipt verifies`, async () => {
        const store = await open(kind, tenancy);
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
          entriesOf(log, peer!.id).includes(ana.id),
          "the administrator erase left the erased id in the peer's entry",
        ).toBe(false);
        expect(
          await liveOf(store, fact!.id),
          "the administrator erase left the org-less derived fact",
        ).toBe("[]");
        expect(receipt, "the administrator erase did not verify").toMatchObject({
          found: true,
          verified: true,
        });
      });
    }
  },
);
