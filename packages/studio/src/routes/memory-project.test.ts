// the project memory routes on a Studio server given a store (startStudioServer's projectMemory): answers match the
// OpenAPI document, a store that fails part way through a set erase answers counts to finish it, and no store answers 404.
// Deterministic fixture: an in-memory store with synthetic records, real HTTP.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/core";
import { checkResponse, studioAuthorization, studioOpenApiDocument } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

/** A store whose `delete` fails from the `failFrom`-th call on, as a file store whose lock times out part way would. */
class FailingStore extends InMemoryMemoryStore {
  deletes = 0;
  constructor(private readonly failFrom: number) { super(); }
  override async delete(...args: Parameters<InMemoryMemoryStore["delete"]>): ReturnType<InMemoryMemoryStore["delete"]> {
    this.deletes += 1;
    if (this.deletes >= this.failFrom) throw new Error("synthetic lock timeout at /private/path/chat-memory.json");
    return super.delete(...args);
  }
}

async function serve(projectMemory?: MemoryStore) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-memory-project-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: { name: "memory-project-test", root: dir, source: "manifest", secretValues: [], entries: [] }, devStore,
    ...(projectMemory === undefined ? {} : { projectMemory }) });
  cleanups.push(async () => { await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true }); });
  return async (method: "GET" | "POST", url: string, body?: unknown) => {
    const response = await fetch(server.url + url, { method, headers: { authorization: studioAuthorization(server.token),
      ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    const checked = checkResponse(studioOpenApiDocument(), method.toLowerCase() as "get" | "post", url, response.status, response.headers.get("content-type") ?? "", text);
    expect(checked.violations, `${method} ${url}: ${response.status}`).toEqual([]);
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown>, text };
  };
}

describe("project memory routes", () => {
  it("answer records, blocks and a set erase in the documented shapes", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "session", ownerId: "owner-a", sessionId: "s1", content: "Synthetic turn.", tags: ["conversation"], importance: 0.3, metadata: { turnRole: "user" } });
    await store.put({ scope: "user", ownerId: "owner-a", content: "Synthetic fact.", tags: ["user-fact"], importance: 0.8, metadata: { sessionId: "s2" } });
    const call = await serve(store);
    const records = await call("GET", "/studio/v1/memory/records?ownerId=owner-a");
    expect(records.status).toBe(200);
    expect((records.body.records as Array<Record<string, unknown>>).map((record) => [record.kind, record.sessionId]).sort()).toEqual([["fact", "s2"], ["user_turn", "s1"]]);
    expect((await call("GET", "/studio/v1/memory/blocks")).status).toBe(200);
    expect((await call("GET", "/studio/v1/memory/records?limit=501")).status).toBe(400);
    expect((await call("GET", "/studio/v1/memory/records?path=/etc")).status).toBe(400);
    // A session named in a record's metadata selects it, as the runtime writes owner-bound non-session records.
    const erased = await call("POST", "/studio/v1/memory/erase", { sessionIds: ["s2"] });
    expect(erased.status).toBe(200);
    expect(erased.body).toMatchObject({ erased: 1, verified: 1 });
    expect(await store.list()).toHaveLength(1);
  });

  it("a set erase that fails part way answers 503 with counts only, and erasing again finishes it", async () => {
    const store = new FailingStore(2);
    for (const n of [1, 2, 3]) await store.put({ scope: "session", ownerId: "owner-a", sessionId: `s${n}`, content: `Synthetic record ${n}.`, tags: [], importance: 0.5 });
    const call = await serve(store);
    const failed = await call("POST", "/studio/v1/memory/erase", { ownerId: "owner-a" });
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ error: { code: "storage_unavailable", message: expect.any(String), details: { selected: 3, erased: 1, kept: 2 } } });
    expect(failed.text).not.toContain("/private/path");
    expect(failed.text).not.toContain("Synthetic record");
    (store as { deletes: number }).deletes = -100;
    const finished = await call("POST", "/studio/v1/memory/erase", { ownerId: "owner-a" });
    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({ erased: 2, verified: 2 });
    expect(await store.list()).toEqual([]);
  });

  it("without a store each route answers 404 memory_store_not_configured", async () => {
    const call = await serve();
    for (const [method, url, body] of [["GET", "/studio/v1/memory/records", undefined], ["GET", "/studio/v1/memory/blocks", undefined],
      ["POST", "/studio/v1/memory/erase", { ownerId: "owner-a" }]] as const) {
      const answer = await call(method, url, body);
      expect(answer.status, url).toBe(404);
      expect((answer.body.error as { code: string }).code).toBe("memory_store_not_configured");
    }
  });
});

// The record's own kind (MemoryRecord.kind) reaches the wire as memoryKind, a property of its own beside `kind`.
describe("project memory records carry the record's memory kind", () => {
  const owned = { scope: "user", ownerId: "owner-k", importance: 0.5 } as const;
  const byContent = (body: Record<string, unknown>) =>
    Object.fromEntries((body.records as Array<Record<string, unknown>>).map((record) => [record.content, record]));

  it("semantic, procedural and preference records report memoryKind; a record without one omits it; kind keeps its values", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ ...owned, kind: "semantic", content: "Synthetic semantic note.", tags: ["user-fact"] });
    await store.put({ ...owned, kind: "procedural", content: "Synthetic procedure.", tags: [], metadata: { turnRole: "assistant" } });
    await store.put({ ...owned, kind: "preference", content: "Synthetic preference.", tags: [], metadata: { turnRole: "user" } });
    await store.put({ ...owned, kind: "episodic", content: "Synthetic episode.", tags: [] });
    await store.put({ ...owned, kind: "working", content: "Synthetic scratch line.", tags: [], metadata: { fact: "synthetic" } });
    await store.put({ ...owned, content: "Synthetic record without a kind.", tags: [] });
    const call = await serve(store);
    const answer = await call("GET", "/studio/v1/memory/records?ownerId=owner-k");
    expect(answer.status).toBe(200);
    const records = byContent(answer.body);
    expect(Object.fromEntries(Object.entries(records).map(([content, record]) => [content, [record.kind, record.memoryKind]]))).toEqual({
      "Synthetic semantic note.": ["fact", "semantic"],
      "Synthetic procedure.": ["assistant_reply", "procedural"],
      "Synthetic preference.": ["user_turn", "preference"],
      "Synthetic episode.": ["other", "episodic"],
      "Synthetic scratch line.": ["fact", "working"],
      "Synthetic record without a kind.": ["other", undefined]
    });
    expect(Object.hasOwn(records["Synthetic record without a kind."]!, "memoryKind")).toBe(false);
  });

  it("a kind outside MemoryKind, or one the record only inherits, is omitted", async () => {
    const store = new InMemoryMemoryStore();
    const known = await store.put({ ...owned, kind: "semantic", content: "Synthetic known kind.", tags: [] });
    const unknown = { ...(await store.put({ ...owned, content: "Synthetic unknown kind.", tags: [] })), kind: "tool_call" };
    const { kind: _kind, ...plain } = await store.put({ ...owned, kind: "procedural", content: "Synthetic inherited kind.", tags: [] });
    const inherited = Object.assign(Object.create({ kind: "procedural" }) as object, plain);
    vi.spyOn(store, "list").mockResolvedValue([known, unknown, inherited] as Awaited<ReturnType<InMemoryMemoryStore["list"]>>);
    const call = await serve(store);
    const records = byContent((await call("GET", "/studio/v1/memory/records?ownerId=owner-k")).body);
    expect(records["Synthetic known kind."]).toMatchObject({ kind: "other", memoryKind: "semantic" });
    for (const content of ["Synthetic unknown kind.", "Synthetic inherited kind."]) {
      expect(records[content], content).toMatchObject({ kind: "other" });
      expect(Object.hasOwn(records[content]!, "memoryKind"), content).toBe(false);
    }
  });
});
