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

// v3.6 (RED), item c1r1 = P1 C1-R1 (review #17887, board t49332 posts 49408/49417; fi-security ruling V36 item 1): an id that
// restoreSnapshot DROPPED is treated like a deleted id, so its older op entries are NOT placed by the id's current holder (an administrator's
// importPortableState under that id) and they COUNT. Evidence class: deterministic fixtures through public entry points only (no model, no network).
//
// Fixture (the review's repro): Ana (org-a, owner-a, user) holds TEXT; s0 = exportSnapshot(); Bo (same scope) cites Ana's id and copies TEXT in
// its metadata; restoreSnapshot(s0) drops Bo and logs NO record.delete, so Bo's record.put entry keeps Ana's id and TEXT; then an administrator
// importPortableState lands a record under Bo's id (reuse org-b/owner-b, org-a/owner-b, org-a/owner-a or org-b/owner-a; "none" = no import).
// Ana is erased via E1 (verifiablyDeleteMemory through an administrator Proxy) or, on the multi-tenant store, the org-a/owner-a tenant VIEW.
// Matrix: 3 store kinds (InMemory, File keyed, File plain) x 5 reuses x {multi-tenant: E1 + VIEW, single-org: E1} = 45 cells.
// Expected once fixed: NEVER verified:true while Bo's pre-restore entries still hold Ana's id or TEXT (either they are scrubbed by an allowed
// positive-placement write and the receipt verifies, or the receipt reads verified:false), never verified:true while TEXT is held in any op entry
// or live record under any id (the erase's own entries name Ana's id, so the store-wide check is on the text); the landed record is byte-identical.
// Review counts: v3.4 HEAD 9/45 (the org-b/owner-a cells), V33 27/45, REL 0/45.

const TEXT = "ZZV36_C1R1_SYNTH_CANARY for ana";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
type Tenancy = "multi-tenant" | "single-org";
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
const cells: readonly [Tenancy, Entry][] = [
  ["multi-tenant", "E1 admin proxy"],
  ["multi-tenant", "org-a VIEW"],
  ["single-org", "E1 admin proxy"],
];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(kind: Kind, tenancy: Tenancy): Promise<{ store: Store; handle: () => Store }> {
  const options = { tenancy };
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v36-c1r1-"));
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

describe("v3.6 c1r1: an id dropped by restoreSnapshot is treated like a deleted id; its current holder never places its older entries", () => {
  for (const kind of kinds)
    for (const reuse of reuses)
      for (const [tenancy, entry] of cells) {
        it(`${tenancy} / ${kind} / reuse ${reuse} / ${entry}: no verified:true over Bo's pre-restore entries holding Ana's id or text; the landed record is untouched`, async () => {
          const { store, handle } = await open(kind, tenancy);
          const ana = await store.put({
            orgId: "org-a",
            ownerId: "owner-a",
            scope: "user",
            content: TEXT,
            tags: [],
            importance: 0.5,
          });
          const s0 = await store.exportSnapshot();
          const bo = await store.put({
            orgId: "org-a",
            ownerId: "owner-a",
            scope: "user",
            content: "bo memo",
            tags: [],
            importance: 0.5,
            metadata: { link: { targetId: ana.id, rel: "cites" }, copied: TEXT },
          });
          const preRestore = new Set(
            (await store.listOperations()).filter((op) => op.memoryId === bo.id).map((op) => op.id),
          );
          await store.restoreSnapshot(s0, { actor: admin.actor });
          expect(await liveOf(handle(), bo.id), "fixture: the restore dropped Bo").toBe("[]");
          const log = await store.listOperations();
          expect(
            log.some((op) => op.kind === "record.delete" && op.memoryId === bo.id),
            "fixture: the restore logged no record.delete for Bo",
          ).toBe(false);
          const held = (entries: readonly MemoryOperation[]) =>
            JSON.stringify(entries.filter((op) => preRestore.has(op.id)));
          expect(held(log), "fixture: Bo's pre-restore entries hold Ana's id and text").toContain(
            TEXT,
          );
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
                  { tenancy },
                );
          const receipt = await verifiablyDeleteMemory(caller, ana.id, FAST);
          expect(await liveOf(handle(), ana.id), "fixture: Ana is erased").toBe("[]");
          const left = held(await handle().listOperations());
          const residual = left.includes(ana.id) || left.includes(TEXT);
          expect(
            { verified: receipt.verified, residual },
            "verified:true while Bo's pre-restore entries still hold Ana's id or text",
          ).not.toEqual({ verified: true, residual: true });
          const anywhere =
            JSON.stringify(await handle().listOperations()) +
            JSON.stringify(await handle().list(undefined, { allTenants: true }));
          expect(
            { verified: receipt.verified, textHeld: anywhere.includes(TEXT) },
            "verified:true while Ana's text is still held in any entry or record, under any id",
          ).not.toEqual({ verified: true, textHeld: true });
          expect(
            await liveOf(handle(), bo.id),
            "the landed record under Bo's id is byte-identical (no write on it)",
          ).toBe(landed);
        });
      }
});
