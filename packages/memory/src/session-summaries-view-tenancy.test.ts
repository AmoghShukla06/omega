import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteVectorMemoryStore } from "./backends/memory-sqlite-vector.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, searchMemoryRecords, type MemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

// round 2 (review #18970 R1, R2). Evidence class: deterministic synthetic fixtures.
// R1: a tenant view's tenancy and its backing store's can differ; for a recap (session-summary) row the stricter one
// holds. A multi-tenant view over a single-org store does not prove an org-less turn's org, so a caller in any org
// gets no recap row from it. The ranked (non-recap) rows through the view are the general admission law's, the same
// rows as at a2dece11. R2: a search whose tenancy is not stated (no store states it) proves no org for an org-less turn.

const recap = "What did we talk about?";
const NO_LEGS = { embedder: null, lexical: null } as const;
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

type Ids = { readonly orgId?: string; readonly ownerId?: string };
type Turn = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

function turns(ids: Ids): Turn[] {
  const rows: Turn[] = [];
  for (const conversationId of ["kiln", "sloop"]) {
    for (let turnIndex = 0; turnIndex < 3; turnIndex += 1) {
      rows.push({ scope: "workspace", workspaceId: "w", ...ids, kind: "episodic", content: `${conversationId} turn ${turnIndex} notes.`,
        tags: [], importance: 0, metadata: { source: { conversationId, sessionId: conversationId, turnIndex,
          turnId: `${conversationId}-${turnIndex}`, speaker: "Ada", timestamp: `2026-01-0${turnIndex + 1}T00:00:00Z` } } });
    }
  }
  return rows;
}

function query(sessionSummaries = true, ids: Ids = {}): MemoryQuery {
  return { text: recap, scopes: ["workspace"], workspaceId: "w", ...ids, limit: 6, retrieval: { mode: "keyword", sessionSummaries } };
}

const recapRows = (rows: readonly MemorySearchResult[]) => rows.filter((row) => row.reason === "session-summary");
const ranked = (rows: readonly MemorySearchResult[]) => rows.filter((row) => row.reason !== "session-summary").map((row) => [row.record.id, row.reason, row.score]);
const FOUR = ["kiln turn 0 notes.", "kiln turn 2 notes.", "sloop turn 0 notes.", "sloop turn 2 notes."];

type Kind = "InMemoryMemoryStore" | "FileMemoryStore" | "SqliteVectorMemoryStore";
const KINDS: readonly Kind[] = ["InMemoryMemoryStore", "FileMemoryStore", "SqliteVectorMemoryStore"];

/** A store of `tenancy` (undefined: the default, single-org) holding the turns. */
async function seeded(kind: Kind, ids: Ids, tenancy?: "single-org" | "multi-tenant"): Promise<MemoryStore> {
  const options = tenancy === undefined ? NO_LEGS : { ...NO_LEGS, tenancy };
  if (kind === "InMemoryMemoryStore") {
    const store = new InMemoryMemoryStore(options);
    for (const row of turns(ids)) await store.put(row);
    return store;
  }
  const directory = await mkdtemp(join(tmpdir(), "omega-ome989r2-")); directories.push(directory);
  const store = kind === "FileMemoryStore"
    ? new FileMemoryStore(join(directory, "memory.json"), options)
    : await SqliteVectorMemoryStore.open(join(directory, "memory.db"), options);
  for (const row of turns(ids)) await store.put(row);
  return store;
}

function view(store: MemoryStore, orgId: string | undefined, tenancy: "single-org" | "multi-tenant"): MemoryStore {
  return createTenantScopedMemoryStore(store, { ...(orgId === undefined ? {} : { orgId }), ownerId: "ari", workspaceId: "w" }, { tenancy });
}

describe.each(KINDS)("R1 the stricter tenancy holds for a tenant view's recap rows (%s)", (kind) => {
  for (const orgId of ["acme", "globex"]) {
    it(`RED-V1: a multi-tenant view (org ${orgId}) over a default single-org store with org-less turns: no recap row`, async () => {
      const scoped = view(await seeded(kind, { ownerId: "ari" }), orgId, "multi-tenant");
      const rows = await scoped.search(query());
      expect(recapRows(rows)).toEqual([]);
      expect(ranked(rows)).toEqual(ranked(await scoped.search(query(false))));
    });
  }

  it("RED-V2: a multi-tenant view over a store stated single-org, org-less turns: no recap row", async () => {
    const scoped = view(await seeded(kind, { ownerId: "ari" }, "single-org"), "globex", "multi-tenant");
    expect(recapRows(await scoped.search(query()))).toEqual([]);
  });

  it("control: a multi-tenant view over a single-org store, turns in the view's org and owner: recaps", async () => {
    const scoped = view(await seeded(kind, { orgId: "acme", ownerId: "ari" }), "acme", "multi-tenant");
    expect(recapRows(await scoped.search(query())).map((row) => row.record.content).sort()).toEqual(FOUR);
  });

  it("control: a multi-tenant view over a multi-tenant store, same org and owner: recaps", async () => {
    const scoped = view(await seeded(kind, { orgId: "acme", ownerId: "ari" }, "multi-tenant"), "acme", "multi-tenant");
    expect(recapRows(await scoped.search(query())).map((row) => row.record.content).sort()).toEqual(FOUR);
  });

  it("control: a single-org view over a single-org store, org-less turns, same owner: recaps", async () => {
    const store = await seeded(kind, { ownerId: "ari" });
    expect(recapRows(await view(store, undefined, "single-org").search(query())).length).toBe(4);
    expect(recapRows(await view(store, "acme", "single-org").search(query())).length).toBe(4);
  });

  it("control: the plain single-org store (no view), org-less turns, same owner: recaps", async () => {
    const store = await seeded(kind, { ownerId: "ari" });
    expect(recapRows(await store.search(query(true, { ownerId: "ari" }))).length).toBe(4);
    expect(recapRows(await store.search(query(true, { orgId: "acme", ownerId: "ari" }))).length).toBe(4);
  });

  it("RED-V3: a multi-tenant view gets no recap row, and the plain store's own search after it still recaps", async () => {
    const store = await seeded(kind, { ownerId: "ari" });
    expect(recapRows(await view(store, "globex", "multi-tenant").search(query()))).toEqual([]);
    expect(recapRows(await store.search(query(true, { orgId: "globex", ownerId: "ari" }))).length).toBe(4);
  });
});

describe("R2 an unstated tenancy proves no org for an org-less turn", () => {
  it("RED-U1: searchMemoryRecords (no store states a tenancy), org-less turns and caller, same owner: no recap row", () => {
    const records = turns({ ownerId: "ari" }).map((row, index) => ({ ...row, id: `t${index}`, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }));
    const rows = searchMemoryRecords(records, query(true, { ownerId: "ari" }));
    expect(recapRows(rows)).toEqual([]);
    expect(ranked(rows)).toEqual(ranked(searchMemoryRecords(records, query(false, { ownerId: "ari" }))));
  });

  it("control: searchMemoryRecords, turns and caller in the same org and owner: recaps", () => {
    const records = turns({ orgId: "acme", ownerId: "ari" }).map((row, index) => ({ ...row, id: `t${index}`, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }));
    expect(recapRows(searchMemoryRecords(records, query(true, { orgId: "acme", ownerId: "ari" }))).map((row) => row.record.content).sort()).toEqual(FOUR);
  });
});
