import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

// (fi-security F2): a session-summary row needs a PROVEN org and an EXACT owner. Evidence class: deterministic
// synthetic fixtures. A proven org is a single-org store, or the record's org equal to the caller's; on a multi-tenant
// store an org absent on one side proves nothing. An exact owner is the record's and the caller's own ownerId, both
// present (an "" id counts as missing) and equal. The general admission law is not changed: the ranked rows match LV6.

const recap = "What did we talk about?";
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

type Ids = { readonly orgId?: string; readonly ownerId?: string };

function turns(ids: Ids): Array<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">> {
  const rows: Array<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">> = [];
  for (const conversationId of ["kiln", "sloop"]) {
    for (let turnIndex = 0; turnIndex < 3; turnIndex += 1) {
      rows.push({ scope: "workspace", workspaceId: "w", ...ids, kind: "episodic", content: `${conversationId} turn ${turnIndex} notes.`,
        tags: [], importance: 0, metadata: { source: { conversationId, sessionId: conversationId, turnIndex,
          turnId: `${conversationId}-${turnIndex}`, speaker: "Ada", timestamp: `2026-01-0${turnIndex + 1}T00:00:00Z` } } });
    }
  }
  return rows;
}

function query(ids: Ids, sessionSummaries = true): MemoryQuery {
  return { text: recap, scopes: ["workspace"], workspaceId: "w", ...ids, limit: 6, retrieval: { mode: "keyword", sessionSummaries } };
}

const recapRows = (rows: readonly MemorySearchResult[]) => rows.filter((row) => row.reason === "session-summary");
const rest = (rows: readonly MemorySearchResult[]) => rows.filter((row) => row.reason !== "session-summary").map((row) => row.record.id);

type Kind = "InMemoryMemoryStore" | "FileMemoryStore";
const KINDS: readonly Kind[] = ["InMemoryMemoryStore", "FileMemoryStore"];

/** A store of `tenancy` holding the turns, written by a single-org store (a multi-tenant put refuses an org-less record). */
async function seeded(kind: Kind, ids: Ids, tenancy: "single-org" | "multi-tenant"): Promise<MemoryStore> {
  if (kind === "InMemoryMemoryStore") {
    const writer = new InMemoryMemoryStore({ embedder: null });
    for (const row of turns(ids)) await writer.put(row);
    if (tenancy === "single-org") return writer;
    const store = new InMemoryMemoryStore({ embedder: null, tenancy });
    await store.restoreSnapshot(await writer.exportSnapshot());
    return store;
  }
  const directory = await mkdtemp(join(tmpdir(), "omega-ref989-")); directories.push(directory);
  const path = join(directory, "memory.json");
  const writer = new FileMemoryStore(path, { embedder: null });
  for (const row of turns(ids)) await writer.put(row);
  return tenancy === "single-org" ? writer : new FileMemoryStore(path, { embedder: null, tenancy });
}

describe.each(KINDS)("F2 recap rows need a proven org and an exact owner (%s)", (kind) => {
  it("RED-1: an org-less turn and a caller in another org on a multi-tenant store: no recap row", async () => {
    const store = await seeded(kind, { ownerId: "ari" }, "multi-tenant");
    const rows = await store.search(query({ orgId: "acme", ownerId: "ari" }));
    expect(recapRows(rows)).toEqual([]);
    expect(rest(rows)).toEqual(rest(await store.search(query({ orgId: "acme", ownerId: "ari" }, false))));
  });

  it("RED-2a: the record names an owner and the caller names none: no recap row", async () => {
    const store = await seeded(kind, { ownerId: "ari" }, "single-org");
    expect(recapRows(await store.search(query({})))).toEqual([]);
  });

  it("RED-2b: the caller names an owner and the record names none: no recap row", async () => {
    const store = await seeded(kind, {}, "single-org");
    expect(recapRows(await store.search(query({ ownerId: "ari" })))).toEqual([]);
  });

  it("RED-3a: an empty-string owner on the caller is missing, not a wildcard: no recap row", async () => {
    const store = await seeded(kind, { ownerId: "ari" }, "single-org");
    expect(recapRows(await store.search(query({ ownerId: "" })))).toEqual([]);
  });

  it("RED-3b: an empty-string org on the caller of a multi-tenant store with an org-less turn: no recap row", async () => {
    const store = await seeded(kind, { ownerId: "ari" }, "multi-tenant");
    // A multi-tenant search that names an owner and an "" org is refused before the read; with an org it runs.
    await expect(store.search(query({ orgId: "", ownerId: "ari" }))).rejects.toThrow();
    expect(recapRows(await store.search(query({ orgId: "acme", ownerId: "ari" })))).toEqual([]);
  });

  it("RED-3d: an empty-string owner on the record is missing, not a wildcard: no recap row", async () => {
    const store = await seeded(kind, { ownerId: "" }, "single-org");
    expect(recapRows(await store.search(query({ ownerId: "ari" })))).toEqual([]);
  });

  it("control: an empty-string org on the record of a multi-tenant store is withheld by admission", async () => {
    const store = await seeded(kind, { orgId: "", ownerId: "ari" }, "multi-tenant");
    expect(await store.search(query({ orgId: "acme", ownerId: "ari" }))).toEqual([]);
  });

  it("RED-3c: neither side names an owner: no recap row", async () => {
    const store = await seeded(kind, {}, "single-org");
    expect(recapRows(await store.search(query({})))).toEqual([]);
  });

  it("control: same org and same owner on a multi-tenant store recaps", async () => {
    const store = await seeded(kind, { orgId: "acme", ownerId: "ari" }, "multi-tenant");
    const rows = await store.search(query({ orgId: "acme", ownerId: "ari" }));
    expect(recapRows(rows).map((row) => row.record.content).sort()).toEqual(["kiln turn 0 notes.", "kiln turn 2 notes.", "sloop turn 0 notes.", "sloop turn 2 notes."]);
  });

  it("control: a single-org store proves the org, with the same owner on both sides", async () => {
    const store = await seeded(kind, { ownerId: "ari" }, "single-org");
    expect(recapRows(await store.search(query({ ownerId: "ari" }))).length).toBe(4);
    expect(recapRows(await store.search(query({ orgId: "acme", ownerId: "ari" }))).length).toBe(4);
  });

  it("control: another owner is withheld by admission, recap or not", async () => {
    const store = await seeded(kind, { ownerId: "ari" }, "single-org");
    expect(await store.search(query({ ownerId: "bo" }))).toEqual([]);
  });

  it("opt-out: sessionSummaries false returns no recap row in any case", async () => {
    const store = await seeded(kind, { orgId: "acme", ownerId: "ari" }, "multi-tenant");
    expect(recapRows(await store.search(query({ orgId: "acme", ownerId: "ari" }, false)))).toEqual([]);
  });
});
