/**
 * (fi-security P2): on a `multi-tenant` store, a record that names no `orgId` (legacy data restored from a
 * `single-org` store, the documented migration path) is bound to no organization, so a workspace id alone does not make it
 * any organization's. An org-tagged caller that names its workspace id lists 0 and searches 0 such records, through the
 * handle and through a tenant view, on the in-memory, file and core SQLite stores; get, update and delete refuse that caller
 * as they did; a caller naming no `orgId` is refused before the store is read, as at the base; the same owner's org-less `user`
 * note follows its authenticated owner (the release contract in memory-identity-scope-tenancy.test.ts); the administrator's
 * `allTenants: true` list still returns the record; and once the record names an organization, that organization's caller
 * lists and searches it. Synthetic data only.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createTenantScopedMemoryStore, FileMemoryStore, InMemoryMemoryStore, type MemoryScopeIdentity, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryQuery, MemoryRecord, MemoryScope } from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-ref1045-"));
  dirs.push(dir);
  return dir;
}

const options = { tenancy: "multi-tenant", embedder: null, lexical: null, graph: false } as const;
type Store = MemoryStore & {
  exportSnapshot(): Promise<unknown>;
  restoreSnapshot(bundle: unknown, options?: unknown): Promise<unknown>;
  get?(id: string, options?: unknown): Promise<MemoryRecord | undefined>;
  update?(id: string, patch: Partial<MemoryRecord>, options?: unknown): Promise<MemoryRecord | undefined>;
  close?(): Promise<void> | void;
};
const OPENERS: ReadonlyArray<readonly [string, () => Promise<Store>]> = [
  ["InMemoryMemoryStore", async () => new InMemoryMemoryStore(options) as unknown as Store],
  ["FileMemoryStore", async () => new FileMemoryStore(join(scratchDir(), "memory.json"), { ...options, encryption: false }) as unknown as Store],
  ["SqliteMemoryStore", async () => (await SqliteMemoryStore.open(":memory:", options)) as unknown as Store]
];

const ORG = "org-synthetic";
const OTHER_ORG = "org-other";
const note = (scope: MemoryScope, identity: MemoryScopeIdentity, content: string) =>
  ({ scope, ...identity, content, tags: ["ref1045"], importance: 0.5 }) as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const LEGACY_WORKSPACE = "Synthetic legacy workspace note";
const LEGACY_USER = "Synthetic legacy user note";
const TAGGED_WORKSPACE = "Synthetic tagged workspace note";

/** The probe's migration path: a single-org store's org-less records, restored into the multi-tenant store by the administrator. */
async function seed(store: Store): Promise<{ legacyWorkspace: MemoryRecord; legacyUser: MemoryRecord; tagged: MemoryRecord }> {
  const legacy = new InMemoryMemoryStore({ ...options, tenancy: "single-org" });
  await legacy.put(note("workspace", { orgId: ORG, workspaceId: "ws-alpha" }, TAGGED_WORKSPACE));
  await legacy.put(note("workspace", { workspaceId: "ws-alpha" }, LEGACY_WORKSPACE));
  await legacy.put(note("user", { ownerId: "owner-alpha", workspaceId: "ws-alpha" }, LEGACY_USER));
  await store.restoreSnapshot(await legacy.exportSnapshot(), { actor: { userId: "fixture-admin" } });
  const all = await store.list(undefined, { allTenants: true });
  const byContent = (content: string) => all.find((record) => record.content === content)!;
  expect(all.map((record) => record.content).sort()).toEqual([LEGACY_USER, LEGACY_WORKSPACE, TAGGED_WORKSPACE].sort());
  expect(byContent(LEGACY_WORKSPACE).orgId).toBeUndefined();
  return { legacyWorkspace: byContent(LEGACY_WORKSPACE), legacyUser: byContent(LEGACY_USER), tagged: byContent(TAGGED_WORKSPACE) };
}

interface Surface {
  list(scope?: MemoryScope): Promise<MemoryRecord[]>;
  search(query: Omit<MemoryQuery, keyof MemoryScopeIdentity>): Promise<MemoryRecord[]>;
}
function surface(store: Store, kind: "handle" | "view", identity: MemoryScopeIdentity): Surface {
  if (kind === "view") {
    const view = createTenantScopedMemoryStore(store, identity);
    return {
      list: (scope) => view.list(scope),
      search: async (query) => (await view.search(query as MemoryQuery)).map((result) => result.record)
    };
  }
  return {
    list: (scope) => store.list(scope, { identity }),
    search: async (query) => (await store.search({ ...query, ...identity } as MemoryQuery)).map((result) => result.record)
  };
}
const contents = (records: readonly MemoryRecord[]) => records.map((record) => record.content).sort();
const query = (scopes: MemoryScope[]) => ({ text: "Synthetic note", scopes, limit: 20 });
async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe.each(OPENERS)("%s (multi-tenant) holding restored org-less records", (_name, open) => {
  describe.each(["handle", "view"] as const)("through the %s", (kind) => {
    it.each(["list", "search"] as const)("an org-tagged caller naming ws-alpha gets 0 org-less workspace records from %s; its own org's record stays visible", async (read) => {
      const store = await open();
      try {
        await seed(store);
        for (const orgId of [ORG, OTHER_ORG]) {
          const caller = surface(store, kind, { orgId, workspaceId: "ws-alpha" });
          const expected = orgId === ORG ? [TAGGED_WORKSPACE] : [];
          if (read === "list") {
            expect(contents(await caller.list("workspace")), `${orgId} list workspace`).toEqual(expected);
            expect(contents(await caller.list()), `${orgId} list`).toEqual(expected);
          } else {
            expect(contents(await caller.search(query(["workspace"]))), `${orgId} search`).toEqual(expected);
            expect(contents(await caller.search(query(["workspace", "user", "global"]))), `${orgId} search every scope`).toEqual(expected);
          }
        }
      } finally {
        await store.close?.();
      }
    });

    it.each(["list", "search"] as const)("an org-tagged owner gets its own org-less user note and not the org-less workspace note from %s; another owner gets neither", async (read) => {
      const store = await open();
      try {
        await seed(store);
        const owner = surface(store, kind, { ownerId: "owner-alpha", orgId: ORG, workspaceId: "ws-alpha" });
        const ownerOnly = surface(store, kind, { ownerId: "owner-alpha", orgId: OTHER_ORG });
        const other = surface(store, kind, { ownerId: "owner-beta", orgId: ORG, workspaceId: "ws-alpha" });
        if (read === "list") {
          expect(contents(await owner.list("user")), "owner list user").toEqual([LEGACY_USER]);
          expect(contents(await owner.list()), "owner list").toEqual([LEGACY_USER, TAGGED_WORKSPACE].sort());
          expect(contents(await ownerOnly.list()), "owner in another org list").toEqual([LEGACY_USER]);
          expect(contents(await other.list()), "other owner list").toEqual([TAGGED_WORKSPACE]);
        } else {
          expect(contents(await owner.search(query(["user"]))), "owner search user").toEqual([LEGACY_USER]);
          expect(contents(await owner.search(query(["user", "workspace"]))), "owner search").toEqual([LEGACY_USER, TAGGED_WORKSPACE].sort());
          expect(contents(await ownerOnly.search(query(["user", "workspace"]))), "owner in another org search").toEqual([LEGACY_USER]);
          expect(contents(await other.search(query(["user", "workspace"]))), "other owner search").toEqual([TAGGED_WORKSPACE]);
        }
      } finally {
        await store.close?.();
      }
    });

    it("a caller naming ws-alpha and no orgId is refused before the store is read", async () => {
      const store = await open();
      try {
        await seed(store);
        const caller = surface(store, kind, { workspaceId: "ws-alpha" });
        expect(await caught(() => caller.list("workspace"))).toMatchObject({ code: "MEMORY_SCOPE", operation: "list" });
        expect(await caught(() => caller.search(query(["workspace"])))).toMatchObject({ code: "MEMORY_SCOPE", operation: "search" });
      } finally {
        await store.close?.();
      }
    });
  });

  it("get, update and delete refuse an org-tagged caller naming ws-alpha and change nothing", async () => {
    const store = await open();
    try {
      const { legacyWorkspace } = await seed(store);
      const identity = { orgId: ORG, workspaceId: "ws-alpha" };
      const before = await store.list("workspace", { allTenants: true });
      if (typeof store.get === "function") expect(await store.get(legacyWorkspace.id, { identity })).toBeUndefined();
      if (typeof store.update === "function") expect(await store.update(legacyWorkspace.id, { content: "Synthetic edited note" }, { identity })).toBeUndefined();
      expect(await store.delete(legacyWorkspace.id, { identity })).toBe(false);
      expect(await createTenantScopedMemoryStore(store, identity).delete(legacyWorkspace.id)).toBe(false);
      expect(await store.list("workspace", { allTenants: true })).toEqual(before);
    } finally {
      await store.close?.();
    }
  });

  it("the administrator's allTenants list returns the org-less records; once the record names an organization, its caller lists and searches it", async () => {
    const store = await open();
    try {
      const { legacyWorkspace } = await seed(store);
      expect(contents(await store.list("workspace", { allTenants: true }))).toEqual([LEGACY_WORKSPACE, TAGGED_WORKSPACE].sort());
      expect(contents(await store.list("workspace", { identity: { orgId: ORG, workspaceId: "ws-alpha" }, allTenants: true }))).toEqual([LEGACY_WORKSPACE, TAGGED_WORKSPACE].sort());
      const bundle = (await store.exportSnapshot()) as { records: MemoryRecord[] };
      const assigned = { ...bundle, records: bundle.records.map((record) => (record.id === legacyWorkspace.id ? { ...record, orgId: ORG } : record)) };
      await store.restoreSnapshot(assigned, { actor: { userId: "fixture-admin" }, allowFingerprintMismatch: true, allowOrgRehome: true, orgId: ORG });
      for (const kind of ["handle", "view"] as const) {
        const caller = surface(store, kind, { orgId: ORG, workspaceId: "ws-alpha" });
        expect(contents(await caller.list("workspace")), `${kind} list`).toEqual([LEGACY_WORKSPACE, TAGGED_WORKSPACE].sort());
        expect(contents(await caller.search(query(["workspace"]))), `${kind} search`).toEqual([LEGACY_WORKSPACE, TAGGED_WORKSPACE].sort());
        const other = surface(store, kind, { orgId: OTHER_ORG, workspaceId: "ws-alpha" });
        expect(contents(await other.list("workspace")), `${kind} other org list`).toEqual([]);
        expect(contents(await other.search(query(["workspace"]))), `${kind} other org search`).toEqual([]);
      }
    } finally {
      await store.close?.();
    }
  });
});

describe("single-org stores keep their org-less rule", () => {
  it("an org-tagged caller of a single-org store lists and searches an org-less workspace record of its workspace", async () => {
    const store = new InMemoryMemoryStore({ ...options, tenancy: "single-org" });
    await store.put(note("workspace", { workspaceId: "ws-alpha" }, LEGACY_WORKSPACE));
    const identity = { orgId: ORG, workspaceId: "ws-alpha" };
    expect(contents(await store.list("workspace", { identity }))).toEqual([LEGACY_WORKSPACE]);
    expect(contents((await store.search({ ...query(["workspace"]), ...identity })).map((result) => result.record))).toEqual([LEGACY_WORKSPACE]);
    expect(contents(await createTenantScopedMemoryStore(store, identity).list("workspace"))).toEqual([LEGACY_WORKSPACE]);
  });
});
