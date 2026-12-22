import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.7 item 2 (C3, addendum candidate 3). Evidence class: deterministic fixtures through public entry points (verifiablyDeleteMemory over
// createTenantScopedMemoryStore; the stores' own put/list). No model, no network. Synthetic canary only.
//
// Through an org-a/owner-a tenant view, a same-org OTHER-OWNER conversation fact that names the erased turn is hidden from the view and is counted
// by the verify's backing read (b1w-V1). When that backing read throws (an ordinary I/O error of the store, a proxy whose verify read throws, a
// transparent proxy of the view itself), the receipt must stay verified:false (fail closed), never verified:true. No retries.

const CANARY = "ZZV37_C3_SYNTH_CANARY";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Mode =
  "io-error" | "proxy-throwing-verify-read" | "transparent-proxy-of-view" | "throwing-list";
const modes: readonly Mode[] = [
  "io-error",
  "proxy-throwing-verify-read",
  "transparent-proxy-of-view",
  "throwing-list",
];
const viewer = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const other = { ...viewer, ownerId: "owner-zz-b" };

async function open(kind: Kind): Promise<MemoryStore> {
  const options = { tenancy: "multi-tenant" as const };
  if (kind === "inmemory") return new InMemoryMemoryStore(options);
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v37-c3-"));
  dirs.push(dir);
  return new FileMemoryStore(
    path.join(dir, "memory.json"),
    kind === "file-plain" ? { ...options, encryption: false as const } : options,
  );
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
const factOf = (turnId: string) => ({
  ...other,
  scope: "session" as const,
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

/** The store and the object the erase runs on, with the backing read made to throw in `mode` once the record is deleted. */
function wire(store: MemoryStore, mode: Mode): MemoryStore {
  let deleted = false;
  const realDelete = store.delete.bind(store);
  (store as unknown as Record<string, unknown>)["delete"] = async (
    ...args: Parameters<MemoryStore["delete"]>
  ) => {
    const out = await realDelete(...args);
    deleted = true;
    return out;
  };
  if (mode === "io-error") {
    // The store's in-store read of every live record (the verify's backing read) fails with an ordinary I/O error after the delete.
    for (const key of Object.getOwnPropertySymbols(Object.getPrototypeOf(store) as object)) {
      if (!String(key.description).includes("erase-verify-live-records")) continue;
      const real = (
        Object.getPrototypeOf(store) as Record<symbol, (...rest: unknown[]) => Promise<unknown>>
      )[key]!;
      Object.defineProperty(store, key, {
        configurable: true,
        writable: true,
        value: async function (this: object, ...rest: unknown[]) {
          if (deleted) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
          return real.apply(this, rest);
        },
      });
    }
    return createTenantScopedMemoryStore(store, { ...viewer }, { tenancy: "multi-tenant" });
  }
  if (mode === "proxy-throwing-verify-read") {
    const proxied = new Proxy(store, {
      get(target, key) {
        if (deleted && typeof key === "symbol" && String(key.description).includes("erase-verify"))
          throw new Error("the verify read failed");
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function"
          ? (value as (...rest: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    return createTenantScopedMemoryStore(proxied, { ...viewer }, { tenancy: "multi-tenant" });
  }
  if (mode === "throwing-list") {
    // a backing store the package did not make (no in-store read): its list across tenants throws after the delete
    const proxied = new Proxy(store, {
      get(target, key) {
        if (typeof key === "symbol" && String(key.description).includes("erase-verify"))
          return undefined;
        const value: unknown = Reflect.get(target, key, target);
        if (key === "list")
          return async (scope: unknown, options?: { allTenants?: boolean }) => {
            if (deleted && options?.allTenants === true)
              throw new Error("SQLITE_BUSY: database is locked");
            return (value as (...rest: unknown[]) => unknown).call(target, scope, options);
          };
        return typeof value === "function"
          ? (value as (...rest: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    return createTenantScopedMemoryStore(proxied, { ...viewer }, { tenancy: "multi-tenant" });
  }
  return new Proxy(
    createTenantScopedMemoryStore(store, { ...viewer }, { tenancy: "multi-tenant" }),
    {},
  );
}

describe("C3 controls: with no hidden copy, a plain view and a view over a transparent proxy of the store verify true", () => {
  for (const control of ["plain view", "view over a transparent proxy of the store"] as const) {
    it(`c3 control inmemory ${control}: verified:true`, async () => {
      const store = await open("inmemory");
      const turn = await store.put({
        ...viewer,
        scope: "session",
        kind: "episodic",
        content: "Ana shared her contact detail",
        tags: ["conversation"],
        importance: 0.3,
      });
      const tenant = createTenantScopedMemoryStore(
        control === "plain view"
          ? store
          : new Proxy(store, {
              get(target, key) {
                const value: unknown = Reflect.get(target, key, target);
                return typeof value === "function"
                  ? (value as (...rest: unknown[]) => unknown).bind(target)
                  : value;
              },
            }),
        { ...viewer },
        { tenancy: "multi-tenant" },
      );
      expect(
        (
          await verifiablyDeleteMemory(tenant, turn.id, {
            verifyAttempts: 1,
            verifyRetryDelayMs: 0,
          })
        ).verified,
      ).toBe(true);
    });
  }
});

describe.each(kinds)(
  "C3 %s store: a backing read that throws keeps the receipt verified:false (fail closed)",
  (kind) => {
    for (const mode of modes) {
      it(`c3 RED ${kind} ${mode}: a hidden same-org other-owner fact naming the erased turn, the backing read throws: verified:false`, async () => {
        const store = await open(kind);
        const turn = await store.put({
          ...viewer,
          scope: "session",
          kind: "episodic",
          content: "Ana shared her contact detail",
          tags: ["conversation"],
          importance: 0.3,
          metadata: { source: source("t1") },
        });
        const fact = await store.put(factOf(turn.id));
        const erasing = wire(store, mode);
        expect(
          (await erasing.list()).map((record) => record.id),
          "fixture: the other owner's fact is hidden from the view",
        ).not.toContain(fact.id);
        const receipt = await verifiablyDeleteMemory(erasing, turn.id, {
          verifyAttempts: 1,
          verifyRetryDelayMs: 0,
        });
        expect(receipt.deleted, "fixture: the view erased its own turn").toBe(true);
        expect(receipt.verified, "a backing read that throws must not read as verified").toBe(
          false,
        );
        expect(JSON.stringify(receipt), "value-free").not.toContain(CANARY);
      });
    }
  },
);
