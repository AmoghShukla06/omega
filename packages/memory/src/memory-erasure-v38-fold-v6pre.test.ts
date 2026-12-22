import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8 fold, item 4 (fi-security 0537f419 V6, P2 EXISTING; writer B left the pre-erase read): the erase of a PARKED record reads the parked
// target's own copy in-store before the erase (memory-deletion.ts, `parkedTarget`, for the bar2-C2 tag-text check). A failure of that read must count
// the tag and fact checks as held (fail closed): verified:false. Evidence class: deterministic fixtures through public entry points (put, tombstone,
// verifiablyDeleteMemory) with the store's parked-record read made to throw on its FIRST call only (the pre-erase read); later reads succeed.
// Control: the same flow with a readable parked layer verifies true. No model, no network. Synthetic canary only.

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
const owner = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const TEXT = "Ana ZZV38FOLD_V6PRE_SYNTH_CANARY private note";

async function open(kind: Kind): Promise<InMemoryMemoryStore | FileMemoryStore> {
  const options = { tenancy: "multi-tenant" as const };
  if (kind === "inmemory") return new InMemoryMemoryStore(options);
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38-fold-v6pre-"));
  dirs.push(dir);
  return new FileMemoryStore(
    path.join(dir, "memory.json"),
    kind === "file-plain" ? { ...options, encryption: false as const } : options,
  );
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
const PARKED_READ = (kind: Kind) =>
  Object.getOwnPropertySymbols(
    (kind === "inmemory" ? InMemoryMemoryStore : FileMemoryStore).prototype,
  ).find((symbol) => symbol.description === "omega.memory.erase-verify-parked-records")!;
const eio = () =>
  Object.assign(new Error("EIO: i/o error, read"), { code: "EIO", errno: -5, syscall: "read" });

describe.each(kinds)("V6 pre-erase parked-target read, %s store (v3.8 fold item 4)", (kind) => {
  for (const failing of [true, false] as const) {
    it(`v6pre ${failing ? "RED" : "control"} ${kind}: ${failing ? "the pre-erase read of the parked target throws once: verified:false" : "a readable parked target: verified:true"}`, async () => {
      const symbol = PARKED_READ(kind);
      expect(symbol, "fixture: the store's parked-record read").toBeDefined();
      const store = await open(kind);
      const ana = await store.put({
        ...owner,
        scope: "user",
        kind: "episodic",
        content: TEXT,
        tags: [],
        importance: 0.3,
      });
      await store.tombstone(ana.id, { reason: "decay-eviction", ...admin } as never);
      expect(
        (await store.listTombstones({ allTenants: true })).map((entry) => entry.id),
        "fixture: Ana is parked",
      ).toContain(ana.id);
      if (failing) {
        const read = (store as unknown as Record<symbol, (this: object) => unknown>)[symbol]!;
        let calls = 0;
        Object.defineProperty(store, symbol, {
          configurable: true,
          value: function (this: object) {
            calls += 1;
            if (calls === 1) throw eio();
            return read.call(this);
          },
        });
      }
      const receipt = await verifiablyDeleteMemory(
        administrator(store as MemoryStore),
        ana.id,
        FAST,
      );
      expect(receipt.deleted || receipt.found, "fixture: the erase ran").toBe(true);
      expect(
        receipt.verified,
        failing
          ? "verified:true while the parked target could not be read"
          : "a readable parked target does not verify",
      ).toBe(!failing);
    });
  }
});
