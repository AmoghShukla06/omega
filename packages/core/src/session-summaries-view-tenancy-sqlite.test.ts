import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTenantScopedMemoryStore, type MemoryStore } from "@omega/memory";
import { afterAll, describe, expect, it } from "vitest";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

// round 2 (review #18970 R1) on the SQLite store. Evidence class: deterministic synthetic fixtures. A tenant
// view's tenancy and its store's can differ; for a recap (session-summary) row the stricter one holds. A multi-tenant
// view over a single-org database does not prove an org-less turn's org: no recap row for a caller in any org. The
// ranked (non-recap) rows through the view are the general admission law's.

const recap = "What did we talk about?";
const root = mkdtempSync(join(tmpdir(), "omega-ome989r2-sqlite-"));
let serial = 0;
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Ids = { readonly orgId?: string; readonly ownerId?: string };

async function seeded(ids: Ids, tenancy?: "single-org" | "multi-tenant"): Promise<SqliteMemoryStore> {
  const store = await SqliteMemoryStore.open(join(root, `memory-${serial += 1}.db`), tenancy === undefined ? undefined : { tenancy });
  for (const conversationId of ["kiln", "sloop"]) {
    for (let turnIndex = 0; turnIndex < 3; turnIndex += 1) {
      await store.put({ scope: "workspace", workspaceId: "w", ...ids, kind: "episodic", content: `${conversationId} turn ${turnIndex} notes.`,
        tags: [], importance: 0, metadata: { source: { conversationId, sessionId: conversationId, turnIndex,
          turnId: `${conversationId}-${turnIndex}`, speaker: "Ada", timestamp: `2026-01-0${turnIndex + 1}T00:00:00Z` } } } as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">);
    }
  }
  return store;
}

function query(sessionSummaries = true, ids: Ids = {}): MemoryQuery {
  return { text: recap, scopes: ["workspace"], workspaceId: "w", ...ids, limit: 6, retrieval: { mode: "keyword", sessionSummaries } };
}

function view(store: SqliteMemoryStore, orgId: string | undefined, tenancy: "single-org" | "multi-tenant"): MemoryStore {
  return createTenantScopedMemoryStore(store as unknown as MemoryStore, { ...(orgId === undefined ? {} : { orgId }), ownerId: "ari", workspaceId: "w" }, { tenancy });
}

const recapRows = (rows: readonly MemorySearchResult[]) => rows.filter((row) => row.reason === "session-summary");
const ranked = (rows: readonly MemorySearchResult[]) => rows.filter((row) => row.reason !== "session-summary").map((row) => [row.record.id, row.reason, row.score]);
const FOUR = ["kiln turn 0 notes.", "kiln turn 2 notes.", "sloop turn 0 notes.", "sloop turn 2 notes."];

describe("R1 the stricter tenancy holds for a tenant view's recap rows (SqliteMemoryStore)", () => {
  for (const orgId of ["acme", "globex"]) {
    it(`RED-V1: a multi-tenant view (org ${orgId}) over a default single-org database with org-less turns: no recap row`, async () => {
      const scoped = view(await seeded({ ownerId: "ari" }), orgId, "multi-tenant");
      const rows = await scoped.search(query());
      expect(recapRows(rows)).toEqual([]);
      expect(ranked(rows)).toEqual(ranked(await scoped.search(query(false))));
    });
  }

  it("RED-V2: a multi-tenant view over a database stated single-org, org-less turns: no recap row", async () => {
    expect(recapRows(await view(await seeded({ ownerId: "ari" }, "single-org"), "globex", "multi-tenant").search(query()))).toEqual([]);
  });

  it("control: a multi-tenant view over a single-org database, turns in the view's org and owner: recaps", async () => {
    const rows = await view(await seeded({ orgId: "acme", ownerId: "ari" }), "acme", "multi-tenant").search(query());
    expect(recapRows(rows).map((row) => row.record.content).sort()).toEqual(FOUR);
  });

  it("control: a single-org view over a single-org database, org-less turns, same owner: recaps", async () => {
    const store = await seeded({ ownerId: "ari" });
    expect(recapRows(await view(store, undefined, "single-org").search(query())).length).toBe(4);
    expect(recapRows(await view(store, "acme", "single-org").search(query())).length).toBe(4);
  });

  it("control: the plain single-org database (no view), org-less turns, same owner: recaps", async () => {
    const store = await seeded({ ownerId: "ari" });
    expect(recapRows(await store.search(query(true, { ownerId: "ari" }))).length).toBe(4);
    expect(recapRows(await store.search(query(true, { orgId: "acme", ownerId: "ari" }))).length).toBe(4);
  });
});
