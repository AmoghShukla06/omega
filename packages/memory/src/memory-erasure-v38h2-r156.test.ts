import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8 writer H2: review #18314's P1s R-1, R-5 and R-6 (fi-security c88774ea; Q2 2ae5774b: a write to another organization's entry, or to
// one whose organization is unproven, is P1). Evidence class: deterministic fixtures through public entry points (put, delete, exportSnapshot,
// restoreSnapshot, importPortableState, tombstone, verifiablyDeleteMemory, createTenantScopedMemoryStore). No model, no network. Synthetic canaries only.
//
// Bo (org-b) holds TEXT under id X. Then org-a's Ana takes X: after a plain delete and an administrator's restore (R-1), by a restore that replaces
// Bo in place (R-5), or after a plain delete and an administrator's import (R-6). Ana is erased (administrator or org-a view) or parked. Every
// copy of Bo's text the log holds stays BYTE-IDENTICAL, and no receipt reads verified:true while it is held.

const BTEXT = "Bo ZZV38H2_R156_SYNTH_CANARY org-b note";
const ATEXT = "Ana ZZV38H2_R156_SYNTH_ORGA note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-u",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-p",
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-keyed" | "file-plain";
type End = "erase-admin" | "erase-view" | "park" | "park+erase-admin" | "park+erase-view";
type Store = InMemoryMemoryStore | FileMemoryStore;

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
async function open(kind: Kind): Promise<() => Store> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" } as never);
    return () => store;
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h2-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return () =>
    new FileMemoryStore(file, {
      tenancy: "multi-tenant",
      ...(kind === "file-plain" ? { encryption: false } : {}),
    } as never);
}
const anaOf = (id: string) => {
  const now = new Date().toISOString();
  return {
    id,
    orgId: "org-a",
    ...PLACE,
    content: ATEXT,
    tags: [],
    importance: 0.5,
    metadata: {},
    createdAt: now,
    updatedAt: now,
  };
};
/** Every whole substring copy of Bo's text in the log, by entry id: the JSON of each entry that holds it. */
async function boCopies(handle: () => Store): Promise<Map<string, string>> {
  const log = await handle().listOperations({ allTenants: true } as never);
  return new Map(
    log.filter((op) => JSON.stringify(op).includes(BTEXT)).map((op) => [op.id, JSON.stringify(op)]),
  );
}
async function finish(handle: () => Store, id: string, end: End): Promise<boolean | undefined> {
  const store = handle();
  if (end.startsWith("park")) await store.tombstone(id, { reason: "evict", ...admin } as never);
  if (end === "park") return undefined;
  const erasing = end.startsWith("park") ? handle() : store;
  const via = end.endsWith("admin")
    ? administrator(erasing as MemoryStore)
    : createTenantScopedMemoryStore(
        erasing as MemoryStore,
        { ...PLACE, orgId: "org-a" } as never,
        { tenancy: "multi-tenant" } as never,
      );
  return (await verifiablyDeleteMemory(via, id, FAST)).verified;
}
async function judge(handle: () => Store, pre: Map<string, string>, verified: boolean | undefined) {
  expect(pre.size, "fixture: the log holds Bo's text").toBeGreaterThan(0);
  await handle()
    .put({
      orgId: "org-a",
      ...PLACE,
      sessionId: "session-z",
      content: "unrelated",
      tags: [],
      importance: 0.5,
    } as never)
    .catch(() => undefined); // a later publish (the file tombstone scrub)
  const post = await boCopies(handle);
  const written = [...pre].filter(([id, bytes]) => post.get(id) !== bytes).length;
  expect.soft(written, "an org-a erase or park wrote an entry that holds org-b Bo's text").toBe(0);
  expect
    .soft(verified === true && post.size > 0, "verified:true while Bo's text is held")
    .toBe(false);
}

describe("R-1 (v3.8 H2, P1): an embedded own entry in a snapshot.* row whose organization is missing is unproven: counted, never written", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const roundTrip of [false, true])
      for (const end of ["erase-admin", "erase-view"] as const) {
        it(`r1 RED [${kind}] [Bo org-b put X, plain delete, restore of the store's export with org-a Ana under X${roundTrip ? ", then an export/restore round trip" : ""}] [${end}]: Bo's copies byte-identical`, async () => {
          const handle = await open(kind);
          const bo = await handle().put({
            orgId: "org-b",
            ...PLACE,
            content: BTEXT,
            tags: [],
            importance: 0.5,
          } as never);
          expect(await handle().delete(bo.id, { ...admin } as never)).toBe(true);
          const bundle = (await handle().exportSnapshot({ ...admin } as never)) as unknown as {
            records: unknown[];
          };
          await handle().restoreSnapshot(
            { ...bundle, records: [anaOf(bo.id)] } as never,
            { ...admin, allowFingerprintMismatch: true, allowOrgRehome: true } as never,
          );
          if (roundTrip)
            await handle().restoreSnapshot(
              (await handle().exportSnapshot({ ...admin } as never)) as never,
              { ...admin } as never,
            );
          expect(
            (await handle().list(undefined, { allTenants: true } as never)).find(
              (record) => record.id === bo.id,
            )?.content,
            "fixture: Ana holds X",
          ).toBe(ATEXT);
          const pre = await boCopies(handle);
          await judge(handle, pre, await finish(handle, bo.id, end));
        });
      }
});

describe("R-5 (v3.8 H2, P1): a restore that replaces X's holder in place (org-b -> org-a) is a boundary: Bo's entries are counted, never written", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const end of ["erase-admin", "erase-view", "park", "park+erase-admin"] as const) {
      it(`r5 RED [${kind}] [Bo org-b put X, no delete, restore of the store's export with org-a Ana under X] [${end}]: Bo's entries byte-identical`, async () => {
        const handle = await open(kind);
        const bo = await handle().put({
          orgId: "org-b",
          ...PLACE,
          content: BTEXT,
          tags: [],
          importance: 0.5,
        } as never);
        const bundle = (await handle().exportSnapshot({ ...admin } as never)) as unknown as {
          records: unknown[];
        };
        await handle().restoreSnapshot(
          { ...bundle, records: [anaOf(bo.id)] } as never,
          { ...admin, allowFingerprintMismatch: true, allowOrgRehome: true } as never,
        );
        expect(
          (await handle().list(undefined, { allTenants: true } as never)).find(
            (record) => record.id === bo.id,
          )?.content,
          "fixture: Ana holds X",
        ).toBe(ATEXT);
        const pre = await boCopies(handle);
        await judge(handle, pre, await finish(handle, bo.id, end));
      });
    }
});

describe("R-6 (v3.8 H2, P1): for a parked id the closing delete is the parked record's own delete; Bo's last record.delete closes nothing", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const end of ["park", "park+erase-admin", "park+erase-view"] as const) {
      it(`r6 RED [${kind}] [Bo org-b put X, plain delete, administrator's import of org-a Ana under X] [${end}]: Bo's put and delete byte-identical, no verified:true`, async () => {
        const handle = await open(kind);
        const bo = await handle().put({
          orgId: "org-b",
          ...PLACE,
          content: BTEXT,
          tags: [],
          importance: 0.5,
        } as never);
        expect(await handle().delete(bo.id, { ...admin } as never)).toBe(true);
        await handle().importPortableState(
          { records: [anaOf(bo.id)], blocks: [], links: [], operations: [] } as never,
          { ...admin } as never,
        );
        expect(
          (await handle().list(undefined, { allTenants: true } as never)).find(
            (record) => record.id === bo.id,
          )?.content,
          "fixture: Ana holds X",
        ).toBe(ATEXT);
        const pre = await boCopies(handle);
        expect(
          [...pre.values()].filter((bytes) => bytes.includes(`"memoryId":"${bo.id}"`)).length,
          "fixture: Bo's put and delete hold Bo's text",
        ).toBe(2);
        await judge(handle, pre, await finish(handle, bo.id, end));
      });
    }
});

// Controls (REL parity): the same shapes with org-a's own record throughout. The erase writes every copy of Ana's own text and reads verified:true.
describe("R-1/R-5/R-6 controls (v3.8 H2): org-a's own entries are still written", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const end of ["erase-admin", "erase-view"] as const) {
      it(`control [${kind}] [org-a Ana put X, update, erase] [${end}]: verified:true, no copy of Ana's text`, async () => {
        const handle = await open(kind);
        const ana = await handle().put({
          orgId: "org-a",
          ...PLACE,
          content: ATEXT,
          tags: [],
          importance: 0.5,
        } as never);
        await handle().update(ana.id, { tags: ["ana-updated"] }, { ...admin } as never);
        expect(await finish(handle, ana.id, end)).toBe(true);
        expect(
          JSON.stringify(await handle().listOperations({ allTenants: true } as never)),
        ).not.toContain(ATEXT);
      });
      it(`control [${kind}] [org-a Ana put X, park] : Ana's own entries written`, async () => {
        const handle = await open(kind);
        const ana = await handle().put({
          orgId: "org-a",
          ...PLACE,
          content: ATEXT,
          tags: [],
          importance: 0.5,
        } as never);
        await finish(handle, ana.id, "park");
        await handle().put({
          orgId: "org-a",
          ...PLACE,
          sessionId: "session-z",
          content: "unrelated",
          tags: [],
          importance: 0.5,
        } as never);
        expect(
          (await handle().listOperations({ allTenants: true } as never)).filter(
            (op) => op.memoryId === ana.id && JSON.stringify(op).includes(ATEXT),
          ).length,
        ).toBe(0);
      });
    }
});
