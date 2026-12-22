/**
 * lead steer (fi-security P2, folded in): a `multi-tenant` tenant view over a `single-org` store. The store admits
 * with its own tenancy, so the view's identity is the only tenancy that can withhold a record that names no `orgId`. A
 * single-org store does not record which organization it serves, so no view identity is proven to be that organization:
 * through a `multi-tenant` view, `list` and `search` return no record that names no `orgId` and is not `global`, for a caller
 * in any organization, its own owner id's records included. A record that names the view's organization stays visible, and
 * a `single-org` view over the same store keeps its org-less rule. In-memory, file, core SQLite and sqlite-vector stores.
 * Synthetic data only.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createTenantScopedMemoryStore, FileMemoryStore, InMemoryMemoryStore, type MemoryScopeIdentity, type MemoryStore } from "@omega/memory";
import { SqliteVectorMemoryStore } from "@omega/memory/backends";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryQuery, MemoryRecord, MemoryScope } from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-ref1045-view-"));
  dirs.push(dir);
  return dir;
}

const legs = { embedder: null, lexical: null, graph: false } as const;
type Store = MemoryStore & { close?(): Promise<void> | void };
const OPENERS: ReadonlyArray<readonly [string, () => Promise<Store>]> = [
  ["InMemoryMemoryStore", async () => new InMemoryMemoryStore({ ...legs, tenancy: "single-org" }) as unknown as Store],
  ["FileMemoryStore", async () => new FileMemoryStore(join(scratchDir(), "memory.json"), { ...legs, tenancy: "single-org", encryption: false }) as unknown as Store],
  ["SqliteMemoryStore", async () => (await SqliteMemoryStore.open(":memory:", { ...legs, tenancy: "single-org" })) as unknown as Store],
  ["SqliteVectorMemoryStore", async () => (await SqliteVectorMemoryStore.open(join(scratchDir(), "vector.db"), { embedder: null, lexical: null, tenancy: "single-org" })) as unknown as Store]
];

const note = (scope: MemoryScope, identity: MemoryScopeIdentity, content: string) =>
  ({ scope, ...identity, content, tags: ["ref1045-view"], importance: 0.5 }) as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const ARI_USER = "Synthetic ari user note";
const ARI_WORKSPACE = "Synthetic ari workspace note";
const ARI_SESSION = "Synthetic ari session note";
const ARI_GLOBEX = "Synthetic ari globex note";
const ARI = { ownerId: "ari", workspaceId: "ws-alpha", sessionId: "s-1" } as const;
const GLOBEX_ARI: MemoryScopeIdentity = { orgId: "globex", ...ARI };
const SCOPES: MemoryScope[] = ["user", "workspace", "session"];

async function seed(store: Store): Promise<void> {
  await store.put(note("user", { ownerId: "ari" }, ARI_USER));
  await store.put(note("workspace", { workspaceId: "ws-alpha", ownerId: "ari" }, ARI_WORKSPACE));
  await store.put(note("session", { sessionId: "s-1", ownerId: "ari" }, ARI_SESSION));
  await store.put(note("user", { ownerId: "ari", orgId: "globex" }, ARI_GLOBEX));
}
const contents = (records: readonly MemoryRecord[]) => records.map((record) => record.content).sort();
const query: MemoryQuery = { text: "Synthetic ari note", scopes: SCOPES, limit: 20 };

describe.each(OPENERS)("a multi-tenant tenant view over a single-org %s", (_name, open) => {
  it.each(["list", "search"] as const)("a globex/ari view gets 0 org-less ari records from %s; ari's globex record stays visible", async (read) => {
    const store = await open();
    try {
      await seed(store);
      for (const identity of [GLOBEX_ARI, { orgId: "initech", ...ARI }]) {
        const view = createTenantScopedMemoryStore(store, identity, { tenancy: "multi-tenant" });
        const expected = identity.orgId === "globex" ? [ARI_GLOBEX] : [];
        const got = read === "list" ? await view.list() : (await view.search(query)).map((result) => result.record);
        expect(contents(got), `${identity.orgId} ${read}`).toEqual(expected);
        for (const scope of SCOPES) {
          if (read === "list") expect(contents(await view.list(scope)), `${identity.orgId} list ${scope}`).toEqual(scope === "user" ? expected : []);
        }
      }
    } finally {
      await store.close?.();
    }
  });

  it("a single-org view over the same store keeps the org-less rule: ari's org-less records stay visible", async () => {
    const store = await open();
    try {
      await seed(store);
      const view = createTenantScopedMemoryStore(store, GLOBEX_ARI);
      expect(contents(await view.list())).toEqual([ARI_GLOBEX, ARI_SESSION, ARI_USER, ARI_WORKSPACE].sort());
      expect(contents((await view.search(query)).map((result) => result.record))).toEqual([ARI_GLOBEX, ARI_SESSION, ARI_USER, ARI_WORKSPACE].sort());
    } finally {
      await store.close?.();
    }
  });
});
