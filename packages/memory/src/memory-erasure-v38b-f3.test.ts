import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8b F3 (review #18164; fi-security ca4024d9, P2 EXISTING; lead steers 1 and 2). Evidence class: deterministic fixtures through public entry
// points (put, createTenantScopedMemoryStore, verifiablyDeleteMemory). No model, no network. Synthetic canaries only.
//
// A wrapper of a tenant view that is not a Proxy, Object.create(view) or a forwarding object, skipped the view's backing read, so a same-org other
// owner's fact naming the erased record, which the view's list hides, was not counted and the receipt read verified:true. A tenant view is recognised
// only by its construction brand (or, through a transparent Proxy, by the view's own token); any other wrapper is refused: both checks count as held.
// Controls: the branded plain view and a transparent Proxy of it count the hidden fact (verified:false) and verify true with no hidden fact.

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
const CANARY = "ZZV38B_F3_SYNTH_CANARY";

async function open(kind: Kind): Promise<{
  store: InMemoryMemoryStore | FileMemoryStore;
  handle: () => InMemoryMemoryStore | FileMemoryStore;
}> {
  const options = { tenancy: "multi-tenant" as const };
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38b-f3-"));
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

type Wrap = "object-create" | "forwarding" | "plain-view" | "proxy-view";
function wrap(view: MemoryStore, how: Wrap): MemoryStore {
  if (how === "object-create") return Object.create(view) as MemoryStore;
  if (how === "forwarding")
    return Object.fromEntries(
      Object.entries(view)
        .filter(([, value]) => typeof value === "function")
        .map(([key, value]) => [
          key,
          (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(view, args),
        ]),
    ) as unknown as MemoryStore;
  if (how === "proxy-view") return new Proxy(view, {});
  return view;
}

describe.each(kinds)(
  "F3 %s store: a wrapper of a tenant view that is not the branded view is refused",
  (kind) => {
    for (const how of ["object-create", "forwarding", "plain-view", "proxy-view"] as const) {
      it(`f3 ${how === "object-create" || how === "forwarding" ? "RED" : "control"} ${kind} ${how}: a hidden same-org other owner's fact naming the erased record gives verified:false`, async () => {
        const opened = await open(kind);
        const turn = await opened.store.put(
          {
            ...owner,
            scope: "user",
            kind: "episodic",
            content: "Ana shared her contact detail",
            tags: ["conversation"],
            importance: 0.3,
            metadata: { source: source("t1") },
          },
          { ...admin } as never,
        );
        await opened.store.put(factOf("user", turn.id), { ...admin } as never);
        const view = createTenantScopedMemoryStore(
          opened.store as MemoryStore,
          { ...owner },
          { tenancy: "multi-tenant" },
        );
        const receipt = await verifiablyDeleteMemory(wrap(view, how), turn.id, FAST);
        expect(receipt.deleted, "fixture: the turn was erased").toBe(true);
        expect(receipt.verified, "verified:true while a hidden fact names the erased record").toBe(
          false,
        );
      });
    }
    for (const how of ["object-create", "forwarding"] as const) {
      it(`f3 RED ${kind} ${how}: with no hidden copy the wrapper is still refused (verified:false, never a pass)`, async () => {
        const opened = await open(kind);
        const turn = await opened.store.put(
          {
            ...owner,
            scope: "user",
            kind: "episodic",
            content: "Ana shared her contact detail",
            tags: ["conversation"],
            importance: 0.3,
          },
          { ...admin } as never,
        );
        const view = createTenantScopedMemoryStore(
          opened.store as MemoryStore,
          { ...owner },
          { tenancy: "multi-tenant" },
        );
        const receipt = await verifiablyDeleteMemory(wrap(view, how), turn.id, FAST);
        expect(receipt.verified).toBe(false);
      });
    }
    for (const how of ["plain-view", "proxy-view"] as const) {
      it(`f3 control ${kind} ${how}: with no hidden copy the branded view verifies true`, async () => {
        const opened = await open(kind);
        const turn = await opened.store.put(
          {
            ...owner,
            scope: "user",
            kind: "episodic",
            content: "Ana shared her contact detail",
            tags: ["conversation"],
            importance: 0.3,
          },
          { ...admin } as never,
        );
        const view = createTenantScopedMemoryStore(
          opened.store as MemoryStore,
          { ...owner },
          { tenancy: "multi-tenant" },
        );
        const receipt = await verifiablyDeleteMemory(wrap(view, how), turn.id, FAST);
        expect(receipt.verified).toBe(true);
      });
    }
    it(`f3 control ${kind} nested-view: a branded view over a branded view verifies true with no hidden copy`, async () => {
      const opened = await open(kind);
      const turn = await opened.store.put(
        {
          ...owner,
          scope: "user",
          kind: "episodic",
          content: "Ana shared her contact detail",
          tags: ["conversation"],
          importance: 0.3,
        },
        { ...admin } as never,
      );
      const inner = createTenantScopedMemoryStore(
        opened.store as MemoryStore,
        { ...owner },
        { tenancy: "multi-tenant" },
      );
      const receipt = await verifiablyDeleteMemory(
        createTenantScopedMemoryStore(inner, { ...owner }, { tenancy: "multi-tenant" }),
        turn.id,
        FAST,
      );
      expect(receipt.verified).toBe(true);
    });
  },
);
