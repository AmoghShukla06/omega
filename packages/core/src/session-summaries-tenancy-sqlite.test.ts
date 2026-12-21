import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

// (fi-security F2) on the SQLite store: a session-summary row needs a PROVEN org (a single-org store, or the
// record's org equal to the caller's) and an EXACT owner (both own ids present, "" counting as missing, and equal).
// Evidence class: deterministic synthetic fixtures. The ranked rows are the general admission law's, as at LV6.

const recap = "What did we talk about?";
const root = mkdtempSync(join(tmpdir(), "omega-ref989-sqlite-"));
let serial = 0;
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Ids = { readonly orgId?: string; readonly ownerId?: string };

/** A database of `tenancy` holding the turns, written single-org (a multi-tenant put refuses an org-less record). */
async function seeded(ids: Ids, tenancy: "single-org" | "multi-tenant"): Promise<SqliteMemoryStore> {
  const path = join(root, `memory-${serial += 1}.db`);
  const writer = await SqliteMemoryStore.open(path);
  for (const conversationId of ["kiln", "sloop"]) {
    for (let turnIndex = 0; turnIndex < 3; turnIndex += 1) {
      await writer.put({ scope: "workspace", workspaceId: "w", ...ids, kind: "episodic", content: `${conversationId} turn ${turnIndex} notes.`,
        tags: [], importance: 0, metadata: { source: { conversationId, sessionId: conversationId, turnIndex,
          turnId: `${conversationId}-${turnIndex}`, speaker: "Ada", timestamp: `2026-01-0${turnIndex + 1}T00:00:00Z` } } } as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">);
    }
  }
  return tenancy === "single-org" ? writer : SqliteMemoryStore.open(path, { tenancy });
}

function query(ids: Ids, sessionSummaries = true): MemoryQuery {
  return { text: recap, scopes: ["workspace"], workspaceId: "w", ...ids, limit: 6, retrieval: { mode: "keyword", sessionSummaries } };
}

const recapRows = (rows: readonly MemorySearchResult[]) => rows.filter((row) => row.reason === "session-summary");
const rest = (rows: readonly MemorySearchResult[]) => rows.filter((row) => row.reason !== "session-summary").map((row) => row.record.id);

describe("F2 recap rows need a proven org and an exact owner (SqliteMemoryStore)", () => {
  it("RED-1: an org-less turn and a caller in another org on a multi-tenant store: no recap row", async () => {
    const store = await seeded({ ownerId: "ari" }, "multi-tenant");
    const rows = await store.search(query({ orgId: "acme", ownerId: "ari" }));
    expect(recapRows(rows)).toEqual([]);
    expect(rest(rows)).toEqual(rest(await store.search(query({ orgId: "acme", ownerId: "ari" }, false))));
  });

  it("RED-2a: the record names an owner and the caller names none: no recap row", async () => {
    expect(recapRows(await (await seeded({ ownerId: "ari" }, "single-org")).search(query({})))).toEqual([]);
  });

  it("RED-2b: the caller names an owner and the record names none: no recap row", async () => {
    expect(recapRows(await (await seeded({}, "single-org")).search(query({ ownerId: "ari" })))).toEqual([]);
  });

  it("RED-3a: an empty-string owner on the caller is missing, not a wildcard: no recap row", async () => {
    expect(recapRows(await (await seeded({ ownerId: "ari" }, "single-org")).search(query({ ownerId: "" })))).toEqual([]);
  });

  it("RED-3d: an empty-string owner on the record is missing, not a wildcard: no recap row", async () => {
    expect(recapRows(await (await seeded({ ownerId: "" }, "single-org")).search(query({ ownerId: "ari" })))).toEqual([]);
  });

  it("control: same org and same owner on a multi-tenant store recaps", async () => {
    const rows = await (await seeded({ orgId: "acme", ownerId: "ari" }, "multi-tenant")).search(query({ orgId: "acme", ownerId: "ari" }));
    expect(recapRows(rows).map((row) => row.record.content).sort()).toEqual(["kiln turn 0 notes.", "kiln turn 2 notes.", "sloop turn 0 notes.", "sloop turn 2 notes."]);
  });

  it("control: a single-org store proves the org, with the same owner on both sides", async () => {
    const store = await seeded({ ownerId: "ari" }, "single-org");
    expect(recapRows(await store.search(query({ ownerId: "ari" }))).length).toBe(4);
    expect(recapRows(await store.search(query({ orgId: "acme", ownerId: "ari" }))).length).toBe(4);
  });

  it("opt-out: sessionSummaries false returns no recap row", async () => {
    const store = await seeded({ orgId: "acme", ownerId: "ari" }, "multi-tenant");
    expect(recapRows(await store.search(query({ orgId: "acme", ownerId: "ari" }, false)))).toEqual([]);
  });
});
