import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.4 (RED), item c1 = P1 bar1b-C1 (review #17722): the CURRENT live holder of an id must not override the place an op entry's own
// snapshot records. Evidence class: deterministic fixtures through public entry points only (no model, no network).
//
// Fixture (the note 17722-p1-repros core): a multi-tenant store; Ana (org-a, owner-a, user) holds TEXT; Bo (same scope) cites Ana's id and
// copies TEXT in its metadata; an administrator plain-deletes Bo (no redaction), so Bo's put/delete entries keep Ana's id and TEXT; then an
// administrator importPortableState lands a new record under Bo's id (reuse org-b/owner-b, org-a/owner-b org-a/owner-a or org-b/owner-a; "none" = no import).
// Ana is erased via E1 (verifiablyDeleteMemory through an administrator Proxy) or the org-a/owner-a tenant VIEW.
// Expected once fixed: NEVER verified:true while Bo's pre-import entries still hold Ana's id or TEXT (either they are scrubbed by an allowed
// positive-placement write and the receipt verifies, or the receipt reads verified:false); the landed record is byte-identical (no write on it).

const TEXT = "ZZV34_C1_SYNTH_CANARY for ana";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const options = { tenancy: "multi-tenant" as const };
type Store = InMemoryMemoryStore | FileMemoryStore;
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Reuse = "none" | "org-b owner-b" | "org-a owner-b" | "org-a owner-a" | "org-b owner-a";
const reuses: readonly Reuse[] = [
  "none",
  "org-b owner-b",
  "org-a owner-b",
  "org-a owner-a",
  "org-b owner-a",
];
type Entry = "E1 admin proxy" | "org-a VIEW";
const entries: readonly Entry[] = ["E1 admin proxy", "org-a VIEW"];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(kind: Kind): Promise<{ store: Store; handle: () => Store }> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v34-c1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(
      file,
      kind === "file-plain" ? { ...options, encryption: false as const } : { ...options },
    );
  return { store: handle(), handle };
}

/** A raw store used by an administrator: it lists and deletes across tenants. */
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

const liveOf = async (store: Store, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );

describe("v3.4 c1: the current holder of a reused id never overrides an entry's own snapshot place", () => {
  for (const kind of kinds)
    for (const reuse of reuses)
      for (const entry of entries) {
        it(`${kind} / reuse ${reuse} / ${entry}: no verified:true over Bo's pre-import entries holding Ana's id or text; the landed record is untouched`, async () => {
          const { store, handle } = await open(kind);
          const ana = await store.put({
            orgId: "org-a",
            ownerId: "owner-a",
            scope: "user",
            content: TEXT,
            tags: [],
            importance: 0.5,
          });
          const bo = await store.put({
            orgId: "org-a",
            ownerId: "owner-a",
            scope: "user",
            content: "bo memo",
            tags: [],
            importance: 0.5,
            metadata: { link: { targetId: ana.id, rel: "cites" }, copied: TEXT },
          });
          expect(await store.delete(bo.id, { ...admin }), "fixture: the plain delete of Bo").toBe(
            true,
          );
          const preImport = new Set(
            (await store.listOperations()).filter((op) => op.memoryId === bo.id).map((op) => op.id),
          );
          const held = (log: readonly MemoryOperation[]) =>
            JSON.stringify(log.filter((op) => preImport.has(op.id)));
          expect(
            held(await store.listOperations()),
            "fixture: Bo's pre-import entries hold Ana's id and text",
          ).toContain(TEXT);
          if (reuse !== "none") {
            const [orgId, ownerId] = reuse.split(" ") as [string, string];
            const now = new Date().toISOString();
            await store.importPortableState({
              records: [
                {
                  id: bo.id,
                  orgId,
                  ownerId,
                  scope: "user",
                  content: "landed by import",
                  tags: [],
                  importance: 0.5,
                  metadata: {},
                  createdAt: now,
                  updatedAt: now,
                },
              ],
              blocks: [],
              links: [],
              operations: [],
            });
          }
          const landed = await liveOf(handle(), bo.id);
          if (reuse !== "none")
            expect(landed, "fixture: the import landed a record under Bo's id").toContain(
              "landed by import",
            );
          const caller =
            entry === "E1 admin proxy"
              ? administrator(store)
              : createTenantScopedMemoryStore(
                  store,
                  { orgId: "org-a", ownerId: "owner-a" },
                  options,
                );
          const receipt = await verifiablyDeleteMemory(caller, ana.id, FAST);
          expect(await liveOf(handle(), ana.id), "fixture: Ana is erased").toBe("[]");
          const left = held(await handle().listOperations());
          const residual = left.includes(ana.id) || left.includes(TEXT);
          expect(
            { verified: receipt.verified, residual },
            "verified:true while Bo's pre-import entries still hold Ana's id or text",
          ).not.toEqual({ verified: true, residual: true });
          expect(
            await liveOf(handle(), bo.id),
            "the landed record under Bo's id is byte-identical (no write on it)",
          ).toBe(landed);
        });
      }
});
