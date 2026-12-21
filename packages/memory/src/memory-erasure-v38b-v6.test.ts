import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8b V6 (fi-security delta read 0537f419, P2 EXISTING, a C3 sibling). Evidence class: deterministic fixtures through public entry points
// (put, tombstone, verifiablyDeleteMemory) with the store's parked-record read made to fail: an injected EIO, a throwing getter, and a Proxy over the
// store whose read of the method throws. No model, no network. Synthetic canaries only.
//
// verifyParkedRecords swallowed any throw, and the fallback counted the unread parked entries with erasureCounts, not the Q3 fact rule: a parked
// same-org OTHER-OWNER user-scope fact naming the erased record was then not counted and the receipt read verified:true. Any parked-read failure must
// count both checks as held (fail closed): verified:false. Control: the same store with a readable parked layer and no such fact verifies true.

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Scope = "user" | "workspace" | "agent" | "session";
const owner = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const other = { ...owner, ownerId: "owner-zz-b" };
const CANARY = "ZZV38B_V6_SYNTH_CANARY";

async function open(kind: Kind): Promise<{
  store: InMemoryMemoryStore | FileMemoryStore;
  handle: () => InMemoryMemoryStore | FileMemoryStore;
}> {
  const options = { tenancy: "multi-tenant" as const };
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38b-v6-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    make = () =>
      new FileMemoryStore(
        file,
        kind === "file-plain" ? { ...options, encryption: false as const } : options,
      );
  return { store: make(), handle: make };
}
function administrator(store: MemoryStore): MemoryStore {
  return new Proxy(store, {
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
const source = (turnId: string) => ({
  version: "omega-conversation-raw/v1",
  conversationId: "conv-1",
  sessionId: "session-a",
  turnIndex: 0,
  turnId,
  speaker: "ana",
  role: "user",
  coordinateSystem: "stored-record",
  originalSpan: { start: 0, end: 10 },
  participants: [{ id: "ana", name: "Ana" }],
});
const factOf = (scope: Scope, turnId: string) => ({
  ...other,
  scope,
  kind: "semantic" as const,
  content: "Ana shared a contact detail",
  tags: ["conversation", "conversation-fact"],
  importance: 0.5,
  metadata: {
    source: source("t1"),
    fact: {
      version: "omega-conversation-fact/v1",
      canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", CANARY]),
      subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
      subject: "Ana",
      relation: "shared",
      object: CANARY,
      assertionStatus: "asserted",
      negated: false,
      event: false,
      sourceRecordIds: [turnId],
      sourceTurnIds: ["t1"],
      sourceSpans: [{ recordId: turnId, turnId: "t1", start: 0, end: 3, quote: "Ana" }],
      participants: [{ id: "ana", name: "Ana" }],
    },
  },
});

const PARKED_READ = (kind: Kind) =>
  Object.getOwnPropertySymbols(
    (kind === "inmemory" ? InMemoryMemoryStore : FileMemoryStore).prototype,
  ).find((symbol) => symbol.description === "omega.memory.erase-verify-parked-records")!;
const eio = () =>
  Object.assign(new Error("EIO: i/o error, read"), { code: "EIO", errno: -5, syscall: "read" });
type Failure = "eio" | "getter" | "proxy";
function failing(
  kind: Kind,
  store: InMemoryMemoryStore | FileMemoryStore,
  failure: Failure,
): MemoryStore {
  const symbol = PARKED_READ(kind);
  if (failure === "eio")
    Object.defineProperty(store, symbol, {
      configurable: true,
      value: () => {
        throw eio();
      },
    });
  if (failure === "getter")
    Object.defineProperty(store, symbol, {
      configurable: true,
      get: () => {
        throw eio();
      },
    });
  const erasing = administrator(store as MemoryStore);
  return failure !== "proxy"
    ? erasing
    : new Proxy(erasing, {
        get(inner, key) {
          if (key === symbol) throw eio();
          return Reflect.get(inner, key);
        },
      });
}

describe.each(kinds)(
  "V6 %s store: a parked-record read that fails counts both checks as held",
  (kind) => {
    for (const failure of ["eio", "getter", "proxy"] as const) {
      it(`v6 RED ${kind} ${failure}: a parked other-owner user-scope fact naming the erased record, unread: verified:false`, async () => {
        expect(PARKED_READ(kind), "fixture: the store's parked-record read").toBeDefined();
        const opened = await open(kind);
        const turn = await opened.store.put({
          ...owner,
          scope: "user",
          kind: "episodic",
          content: "Ana shared her contact detail",
          tags: ["conversation"],
          importance: 0.3,
          metadata: { source: source("t1") },
        });
        const fact = await opened.store.put(factOf("user", turn.id));
        await opened.store.tombstone(fact.id, { reason: "decay-eviction", ...admin } as never);
        expect(
          (await opened.store.listTombstones({ allTenants: true })).map((entry) => entry.id),
          "fixture: the fact is parked",
        ).toContain(fact.id);
        const receipt = await verifiablyDeleteMemory(
          failing(kind, opened.store, failure),
          turn.id,
          FAST,
        );
        expect(receipt.deleted, "fixture: the turn was erased").toBe(true);
        expect(receipt.verified, "verified:true while a parked record could not be read").toBe(
          false,
        );
      });
    }
    it(`v6 control ${kind}: a readable parked layer with an unrelated parked record verifies true`, async () => {
      const opened = await open(kind);
      const turn = await opened.store.put({
        ...owner,
        scope: "user",
        kind: "episodic",
        content: "Ana shared her contact detail",
        tags: ["conversation"],
        importance: 0.3,
        metadata: { source: source("t1") },
      });
      const unrelated = await opened.store.put({
        ...other,
        scope: "user",
        kind: "episodic",
        content: "Bo keeps a plain note",
        tags: ["bo"],
        importance: 0.3,
      });
      await opened.store.tombstone(unrelated.id, { reason: "decay-eviction", ...admin } as never);
      const receipt = await verifiablyDeleteMemory(
        administrator(opened.store as MemoryStore),
        turn.id,
        FAST,
      );
      expect(receipt.verified).toBe(true);
    });
  },
);
