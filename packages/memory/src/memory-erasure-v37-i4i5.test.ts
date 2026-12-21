import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.7 items 4 (b2wn1-user-scope-count) and 5 (MAC-FP-ERASED-LEDGER). Evidence class: deterministic fixtures through public entry points
// (verifiablyDeleteMemory, the stores' own put/list/listOperations, createTenantScopedMemoryStore). No model, no network. Synthetic canaries only.
//
// Item 4: a same-org OTHER-OWNER conversation fact that names the erased record as a source is COUNTED (verified:false) and never written (byte-identical),
// in every scope (user, workspace, agent, session), for an administrator erase (E1) and for the record owner's tenant view.
// Item 5: on a keyed file store, an erased content that happens to equal the erased record's owner id, scope, a bound id or the erase instant is not
// matched against the store's own `erased` ledger strings (recognised by structure): a clean erase verifies true.

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
afterEach(() => {
  vi.useRealTimers();
});
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Scope = "user" | "workspace" | "agent" | "session";
const scopes: readonly Scope[] = ["user", "workspace", "agent", "session"];
const owner = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const other = { ...owner, ownerId: "owner-zz-b" };
const CANARY = "ZZV37_I4_SYNTH_CANARY";

async function open(kind: Kind): Promise<{
  store: InMemoryMemoryStore | FileMemoryStore;
  handle: () => InMemoryMemoryStore | FileMemoryStore;
}> {
  const options = { tenancy: "multi-tenant" as const };
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v37-i4i5-"));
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

describe.each(kinds)(
  "item 4 %s store: a same-org other owner's fact naming the erased record is counted, never written, in every scope",
  (kind) => {
    for (const scope of scopes)
      for (const route of ["E1", "view"] as const) {
        it(`i4 RED ${kind} ${scope} ${route}: verified:false and the other owner's fact and its entries are byte-identical`, async () => {
          const opened = await open(kind);
          const turn = await opened.store.put({
            ...owner,
            scope,
            kind: "episodic",
            content: "Ana shared her contact detail",
            tags: ["conversation"],
            importance: 0.3,
            metadata: { source: source("t1") },
          });
          const fact = await opened.store.put(factOf(scope, turn.id));
          const bytes = async () =>
            JSON.stringify([
              (await opened.handle().list(undefined, { allTenants: true })).filter(
                (record) => record.id === fact.id,
              ),
              (await opened.handle().listOperations({ allTenants: true })).filter(
                (op) => op.memoryId === fact.id,
              ),
            ]);
          const before = await bytes();
          const erasing =
            route === "E1"
              ? administrator(opened.store as MemoryStore)
              : createTenantScopedMemoryStore(
                  opened.store as MemoryStore,
                  { ...owner },
                  { tenancy: "multi-tenant" },
                );
          const receipt = await verifiablyDeleteMemory(erasing, turn.id, FAST);
          expect(receipt.deleted, "fixture: the turn was erased").toBe(true);
          expect(await bytes(), "the other owner's fact was written").toBe(before);
          expect(
            receipt.verified,
            "verified:true while another owner's fact names the erased record",
          ).toBe(false);
        });
      }
  },
);

describe("item 5 file-keyed store: the store's own erased ledger strings are not candidate copies (recognised by structure)", () => {
  const INSTANT = "2026-11-27T01:02:03.004Z";
  const contents: ReadonlyArray<[string, (scope: Scope) => string]> = [
    ["owner id", () => owner.ownerId],
    ["scope", (scope) => scope],
    [
      "bound id",
      (scope) =>
        scope === "user"
          ? owner.orgId
          : scope === "workspace"
            ? owner.workspaceId
            : scope === "agent"
              ? owner.agentId
              : owner.sessionId,
    ],
    ["erase instant", () => INSTANT],
  ];
  for (const [name, contentOf] of contents)
    for (const scope of ["user", "workspace", "session"] as const) {
      it(`i5 RED ${scope}, content equal to the ${name}: a clean administrator erase verifies true`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date(INSTANT));
        const opened = await open("file-keyed");
        const record = await opened.store.put({
          ...owner,
          scope,
          kind: "episodic",
          content: contentOf(scope),
          tags: [],
          importance: 0.3,
        });
        const receipt = await verifiablyDeleteMemory(
          administrator(opened.store as MemoryStore),
          record.id,
          FAST,
        );
        expect(receipt.deleted).toBe(true);
        expect(receipt, "a clean erase fails on the store's own ledger strings").toMatchObject({
          verified: true,
        });
      });
    }
});
